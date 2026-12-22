import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Loader2, Sparkles } from 'lucide-react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  MEMORY_KINDS,
  MEMORY_KIND_LABELS,
  MEMORY_MODE_LABELS,
  memoryKindGroup,
} from '@/modules/workbench-shell/model';
import type { MemoryKind } from '@/modules/workbench-shell/model';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { NotifyFn } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { httpStatusOf, useStaysOpenBeside } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import { Badge, Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';

export type ProjectMemoryEntry = {
  id: string;
  title?: string;
  filename?: string;
  kind: string;
  state: 'candidate' | 'adopted' | 'invalidated' | string;
  mode?: 'manual' | 'auto' | null;
  source?: string;
  body: string;
  branch?: string | null;
  archived?: boolean;
  version?: number;
  staleWarning?: { reason: string } | null;
  updatedAt: number;
  createdAt?: number;
};

export type ProjectMemoryProposal = {
  id: string;
  text: string;
  source: string;
  provider?: string;
  createdAt: number;
};

type MemoryPreviewChange = {
  action: 'create' | 'update' | string;
  kind: string;
  title: string;
  body: string;
  previous?: { title?: string; body?: string } | null;
};

type MemoryPreviewDraft = {
  draftId: string;
  changes: MemoryPreviewChange[];
};

export type MemoryNoteDialogMode = 'note' | 'file';

export type MemoryNoteDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  portalApi: PortalApiClient;
  /** `'note'` = natural-language 记一条 / proposal review; `'file'` = direct Markdown entry create/edit. */
  mode: MemoryNoteDialogMode;
  /** Existing entry when editing in `'file'` mode. */
  entry?: ProjectMemoryEntry | null;
  /** Session-proposed note when reviewing in `'note'` mode. */
  proposal?: ProjectMemoryProposal | null;
  onSaved: () => Promise<void> | void;
  onNotify?: NotifyFn;
};

function MemoryNoteDialogForm({
  onOpenChange,
  projectId,
  portalApi,
  mode,
  entry = null,
  proposal = null,
  onSaved,
  onNotify,
  onPointerDownOutside,
}: Omit<MemoryNoteDialogProps, 'open'> & { onPointerDownOutside: () => void }) {
  const initialNoteText = mode === 'note' ? (proposal?.text ?? '') : '';
  const shouldAutoPreview = Boolean(mode === 'note' && proposal && initialNoteText.trim());

  // Natural-language note state
  const [noteText, setNoteText] = useState(initialNoteText);
  const [draft, setDraft] = useState<MemoryPreviewDraft | null>(null);
  const [noteStatus, setNoteStatus] = useState(shouldAutoPreview ? '正在整理建议，尚未保存…' : '');
  const [noteError, setNoteError] = useState('');
  const [noteBusy, setNoteBusy] = useState(shouldAutoPreview);
  const [confirmUncertain, setConfirmUncertain] = useState(false);
  const [canDropProposal, setCanDropProposal] = useState(false);
  const generationRef = useRef(0);

  // Direct file editor state
  const [title, setTitle] = useState(entry?.title ?? '');
  const [filename, setFilename] = useState(entry?.filename ?? '');
  const [kind, setKind] = useState<MemoryKind>(memoryKindGroup(entry?.kind ?? 'environment'));
  // What the user writes is protected unless they say otherwise, also when editing a file kept automatically.
  const [entryMode, setEntryMode] = useState<'manual' | 'auto'>('manual');
  const [body, setBody] = useState(entry?.body ?? '');
  const [fileError, setFileError] = useState('');
  const [fileBusy, setFileBusy] = useState(false);

  const runPreview = useCallback(
    async (rawText: string, activeProposal: ProjectMemoryProposal | null) => {
      const trimmed = rawText.trim();
      if (!trimmed) {
        setNoteError('请先输入想记住的内容');
        return;
      }
      const token = ++generationRef.current;
      setDraft(null);
      setCanDropProposal(false);
      setConfirmUncertain(false);
      setNoteBusy(true);
      setNoteError('');
      setNoteStatus('正在整理建议，尚未保存…');
      try {
        const result = await portalApi.projects.memory.previewNotes(projectId, {
          text: trimmed,
          ...(activeProposal ? { proposalId: activeProposal.id } : {}),
        });
        if (generationRef.current !== token) return;
        const changes = Array.isArray(result.changes) ? (result.changes as MemoryPreviewChange[]) : null;
        if (!changes) throw new Error('建议格式不正确，请重试');
        if (changes.length === 0) {
          setNoteStatus(
            activeProposal
              ? '项目记忆里已经有这些内容，没有需要保存的变更；可以丢弃这条记录。'
              : '没有需要保存的变更。',
          );
          setCanDropProposal(Boolean(activeProposal));
          return;
        }
        const draftId = typeof result.draftId === 'string' ? result.draftId : '';
        if (!/^[a-f0-9]{32}$/.test(draftId)) {
          throw new Error('建议缺少确认凭据，请重试');
        }
        setDraft({ draftId, changes });
        setNoteStatus(
          `共 ${changes.length} 项建议，确认后保存为手动保护。建议 15 分钟内有效；修改输入后需重新整理。`,
        );
      } catch (err) {
        if (generationRef.current !== token) return;
        setNoteStatus('未保存任何记忆。');
        setNoteError(errorMessage(err, '整理建议失败'));
        if (activeProposal && httpStatusOf(err) === 404) {
          void onSaved();
        }
      } finally {
        if (generationRef.current === token) {
          setNoteBusy(false);
        }
      }
    },
    [onSaved, portalApi.projects.memory, projectId],
  );

  // Auto-preview when reviewing an agent-proposed note
  useEffect(() => {
    if (!shouldAutoPreview || !proposal) return;
    const trimmed = initialNoteText.trim();
    if (!trimmed) return;
    const token = ++generationRef.current;
    let cancelled = false;
    void (async () => {
      try {
        const result = await portalApi.projects.memory.previewNotes(projectId, {
          text: trimmed,
          proposalId: proposal.id,
        });
        if (cancelled || generationRef.current !== token) return;
        const changes = Array.isArray(result.changes) ? (result.changes as MemoryPreviewChange[]) : null;
        if (!changes) throw new Error('建议格式不正确，请重试');
        if (changes.length === 0) {
          setNoteStatus('项目记忆里已经有这些内容，没有需要保存的变更；可以丢弃这条记录。');
          setCanDropProposal(true);
          return;
        }
        const draftId = typeof result.draftId === 'string' ? result.draftId : '';
        if (!/^[a-f0-9]{32}$/.test(draftId)) {
          throw new Error('建议缺少确认凭据，请重试');
        }
        setDraft({ draftId, changes });
        setNoteStatus(
          `共 ${changes.length} 项建议，确认后保存为手动保护。建议 15 分钟内有效；修改输入后需重新整理。`,
        );
      } catch (err) {
        if (cancelled || generationRef.current !== token) return;
        setNoteStatus('未保存任何记忆。');
        setNoteError(errorMessage(err, '整理建议失败'));
        if (httpStatusOf(err) === 404) {
          void onSaved();
        }
      } finally {
        if (!cancelled && generationRef.current === token) {
          setNoteBusy(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      generationRef.current += 1;
    };
  }, [initialNoteText, onSaved, portalApi.projects.memory, projectId, proposal, shouldAutoPreview]);

  const handleNoteInputChange = (next: string) => {
    generationRef.current += 1;
    setNoteText(next);
    setDraft(null);
    setCanDropProposal(false);
    setConfirmUncertain(false);
    setNoteError('');
    setNoteStatus('');
  };

  const handlePreviewSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (noteBusy) return;
    void runPreview(noteText, proposal);
  };

  const handleConfirmSave = async () => {
    if (noteBusy || !draft) return;
    const token = generationRef.current;
    const selected = draft;
    setNoteBusy(true);
    setNoteError('');
    setNoteStatus('正在保存到主节点…');
    try {
      await portalApi.projects.memory.confirmNotes(projectId, { draftId: selected.draftId });
      if (generationRef.current === token) {
        onOpenChange(false);
      }
      onNotify?.('已保存到项目记忆，默认手动保护', 'success');
      await onSaved();
    } catch (err) {
      if (generationRef.current !== token) return;
      const status = httpStatusOf(err);
      if (status && [400, 403, 404, 409, 413].includes(status)) {
        setDraft(null);
        setConfirmUncertain(false);
        setNoteStatus('请重新查看记忆，再整理建议。');
      } else {
        setConfirmUncertain(true);
        setNoteStatus('尚未确认保存结果。请重试同一份建议，不会重复添加。');
      }
      setNoteError(errorMessage(err, '保存记忆失败'));
    } finally {
      if (generationRef.current === token) {
        setNoteBusy(false);
      }
    }
  };

  const handleDropProposal = async () => {
    if (noteBusy || !proposal) return;
    setNoteBusy(true);
    setNoteError('');
    try {
      await portalApi.projects.memory.deleteProposal(projectId, proposal.id);
      onOpenChange(false);
      onNotify?.('已丢弃这条记录', 'success');
      await onSaved();
    } catch (err) {
      setNoteError(errorMessage(err, '丢弃失败'));
    } finally {
      setNoteBusy(false);
    }
  };

  const handleFileSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (fileBusy) return;
    if (!body.trim()) {
      setFileError('请输入记忆内容');
      return;
    }
    setFileBusy(true);
    setFileError('');
    try {
      const savedKind = entry && memoryKindGroup(entry.kind) === kind ? entry.kind : kind;
      const payload: Record<string, unknown> = {
        kind: savedKind,
        title: title.trim(),
        mode: entryMode,
        body,
        ...(filename.trim() ? { filename: filename.trim() } : {}),
        ...(entry && entry.version !== undefined ? { version: entry.version } : {}),
      };
      if (entry) {
        await portalApi.projects.data.update(projectId, 'memory', entry.id, payload);
        onNotify?.('记忆已更新', 'success');
      } else {
        await portalApi.projects.data.create(projectId, 'memory', payload);
        onNotify?.('已添加记忆文件', 'success');
      }
      onOpenChange(false);
      await onSaved();
    } catch (err) {
      const msg = errorMessage(err, entry ? '更新记忆失败' : '创建记忆失败');
      setFileError(msg);
      if (httpStatusOf(err) === 409) {
        void onSaved();
      }
    } finally {
      setFileBusy(false);
    }
  };

  return (
    <DialogContent
      className="max-h-[88dvh] w-[calc(100%-2rem)] max-w-xl overflow-y-auto p-5"
      onPointerDownOutside={onPointerDownOutside}
    >
      {mode === 'note' ? (
          <div className="space-y-4">
            <DialogTitle className="not-sr-only flex items-center gap-2 text-base font-semibold text-foreground">
              <Sparkles className="size-4 text-primary" />
              {proposal ? '整理会话提交的记录' : '记一条'}
            </DialogTitle>

            <form onSubmit={handlePreviewSubmit} className="space-y-3">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-foreground" htmlFor="memory-note-input">
                  {proposal ? '会话提交的内容（可以先修改）' : '想让项目记住什么？'}
                </label>
                <textarea
                  id="memory-note-input"
                  rows={5}
                  maxLength={Math.max(2000, proposal?.text.length ?? 0)}
                  value={noteText}
                  disabled={noteBusy || confirmUncertain}
                  onChange={(event) => handleNoteInputChange(event.target.value)}
                  placeholder="例如：部署前必须跑测试，生产环境使用 PostgreSQL。不需要写文件名或 Markdown。"
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                  required
                />
                <p className="text-[11px] text-muted-foreground">
                  在主节点自动分类并查找相关主题。先看建议，确认后才保存为手动保护；请勿输入密钥或密码。
                </p>
              </div>

              {noteStatus && (
                <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
                  {noteStatus}
                </p>
              )}
              {noteError && (
                <p role="alert" className="text-xs text-destructive">
                  {noteError}
                </p>
              )}

              {draft && (
                <div className="space-y-2.5" aria-label="建议预览">
                  {draft.changes.map((change, index) => (
                    <article
                      key={`${change.title}-${index}`}
                      className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                          {change.action === 'update' ? '合并到已有主题' : '新增主题'}
                        </Badge>
                        <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                          {MEMORY_KIND_LABELS[change.kind] ?? change.kind}
                        </Badge>
                        <span className="font-medium text-foreground">{change.title}</span>
                      </div>
                      {change.previous?.body && (
                        <details className="text-muted-foreground">
                          <summary className="cursor-pointer">
                            查看原内容：{change.previous.title || change.title}
                          </summary>
                          <p className="mt-1 whitespace-pre-wrap rounded border border-border/60 bg-background p-2">
                            {change.previous.body}
                          </p>
                        </details>
                      )}
                      <p className="whitespace-pre-wrap text-foreground">{change.body}</p>
                    </article>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={noteBusy && !confirmUncertain}
                  onClick={() => onOpenChange(false)}
                >
                  取消
                </Button>
                {canDropProposal && proposal && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={noteBusy}
                    onClick={() => void handleDropProposal()}
                  >
                    丢弃这条记录
                  </Button>
                )}
                <Button
                  type="submit"
                  variant={draft ? 'outline' : 'default'}
                  size="sm"
                  disabled={noteBusy || confirmUncertain}
                >
                  {noteBusy && !draft && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                  {draft ? '重新整理' : '整理建议'}
                </Button>
                {draft && (
                  <Button
                    type="button"
                    size="sm"
                    disabled={noteBusy}
                    onClick={() => void handleConfirmSave()}
                  >
                    {noteBusy && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                    {confirmUncertain ? '重试确认保存' : '确认保存'}
                  </Button>
                )}
              </div>
            </form>
          </div>
        ) : (
          <div className="space-y-4">
            <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
              {entry ? '编辑记忆' : '添加记忆文件'}
            </DialogTitle>

            <form onSubmit={(event) => void handleFileSubmit(event)} className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-foreground" htmlFor="memory-file-title">
                    标题
                  </label>
                  <Input
                    id="memory-file-title"
                    value={title}
                    maxLength={120}
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder="例如：开发环境"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-foreground" htmlFor="memory-file-name">
                    文件名（.md）
                  </label>
                  <Input
                    id="memory-file-name"
                    value={filename}
                    maxLength={104}
                    onChange={(event) => setFilename(event.target.value)}
                    placeholder="例如：architecture.md（留空自动命名）"
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-foreground" htmlFor="memory-file-kind">
                    类型
                  </label>
                  <select
                    id="memory-file-kind"
                    value={kind}
                    onChange={(event) => setKind(event.target.value as MemoryKind)}
                    className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
                  >
                    {MEMORY_KINDS.map((option) => (
                      <option key={option} value={option}>
                        {MEMORY_KIND_LABELS[option]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-foreground" htmlFor="memory-file-mode">
                    维护方式
                  </label>
                  <select
                    id="memory-file-mode"
                    value={entryMode}
                    onChange={(event) => setEntryMode(event.target.value as 'manual' | 'auto')}
                    className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
                  >
                    <option value="manual">{MEMORY_MODE_LABELS.manual}</option>
                    <option value="auto">{MEMORY_MODE_LABELS.auto}</option>
                  </select>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-foreground" htmlFor="memory-file-body">
                  内容（Markdown）
                </label>
                <textarea
                  id="memory-file-body"
                  rows={10}
                  value={body}
                  onChange={(event) => setBody(event.target.value)}
                  placeholder="按主题记录环境、决策或经验，支持 Markdown；请勿粘贴凭据。"
                  className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                  required
                />
                <p className="text-[11px] text-muted-foreground">
                  建议按 64 KiB 拆分主题，单文件最多 1 MiB。文件保存在主节点上。手工保存默认保护；选择允许自动整理后，模型可根据会话修改或删除此文件。
                </p>
              </div>

              {entry?.state === 'candidate' && (
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  这是会话生成的候选记忆，保存修改后仍为候选，采纳后生效。
                </p>
              )}

              {fileError && (
                <p role="alert" className="text-xs text-destructive">
                  {fileError}
                </p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                  取消
                </Button>
                <Button type="submit" size="sm" disabled={fileBusy}>
                  {fileBusy && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                  {entry ? '保存' : '添加'}
                </Button>
              </div>
            </form>
          </div>
        )}
      </DialogContent>
  );
}

export function MemoryNoteDialog({
  open,
  onOpenChange,
  projectId,
  portalApi,
  mode,
  entry = null,
  proposal = null,
  onSaved,
  onNotify,
}: MemoryNoteDialogProps) {
  const dialog = useStaysOpenBeside(onOpenChange);
  const formKey = `${projectId}:${mode}:${entry?.id ?? ''}:${entry?.version ?? ''}:${proposal?.id ?? ''}`;
  return (
    <Dialog open={open} onOpenChange={dialog.onOpenChange}>
      {open ? (
        <MemoryNoteDialogForm
          key={formKey}
          onOpenChange={onOpenChange}
          projectId={projectId}
          portalApi={portalApi}
          mode={mode}
          entry={entry}
          proposal={proposal}
          onSaved={onSaved}
          onNotify={onNotify}
          onPointerDownOutside={dialog.onPointerDownOutside}
        />
      ) : null}
    </Dialog>
  );
}

import { AlertTriangle, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { getFileIconData } from '@/modules/file-tree';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { PendingClosePrompt } from '@/modules/code-editor/types/editorTabs';

type UnsavedChangesDialogProps = {
  prompt: PendingClosePrompt | null;
  onSaveAndClose: () => Promise<void>;
  onDiscardAndClose: () => void;
  onCancel: () => void;
};

/** Modal confirmation dialog for closing one or more dirty editor tabs (replaces window.confirm in multi-tab mode). */
export default function UnsavedChangesDialog({
  prompt,
  onSaveAndClose,
  onDiscardAndClose,
  onCancel,
}: UnsavedChangesDialogProps) {
  const { t } = useTranslation('codeEditor');

  const isOpen = prompt !== null;
  const dirtyCount = prompt?.dirtyTabs.length ?? 0;
  const isBatch = prompt?.kind === 'batch' && dirtyCount > 1;
  const singleFile = prompt?.dirtyTabs[0];

  const title = isBatch
    ? t('unsavedDialog.batchTitle', 'Save changes to {{count}} unsaved files?', { count: dirtyCount })
    : prompt?.kind === 'replace-diff'
      ? t('unsavedDialog.replaceDiffTitle', 'Save changes to "{{fileName}}" before loading new diff?', {
        fileName: singleFile?.name ?? '',
      })
      : prompt?.kind === 'reload'
        ? t('unsavedDialog.reloadTitle', 'Discard changes to "{{fileName}}" and load it from disk?', {
          fileName: singleFile?.name ?? '',
        })
        : t('unsavedDialog.singleTitle', 'Save changes to "{{fileName}}"?', {
          fileName: singleFile?.name ?? '',
        });

  const description = isBatch
    ? t('unsavedDialog.batchBody', 'Your changes in the files below will be lost if you close without saving.')
    : prompt?.kind === 'reload'
      ? t('unsavedDialog.reloadBody', 'Your unsaved changes in this file will be lost.')
      : t('unsavedDialog.singleBody', "Your changes will be lost if you don't save them.");

  const saveLabel = isBatch
    ? t('unsavedDialog.saveAllAndClose', 'Save All & Close')
    : prompt?.kind === 'replace-diff'
      ? t('unsavedDialog.saveAndReload', 'Save & Continue')
      : t('unsavedDialog.saveAndClose', 'Save & Close');

  const discardLabel = isBatch
    ? t('unsavedDialog.discardAll', 'Discard All')
    : t('unsavedDialog.discard', 'Discard');

  const cancelLabel = t('unsavedDialog.cancel', 'Cancel');

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !prompt?.saving) {
          onCancel();
        }
      }}
    >
      <DialogContent
        data-escape-layer=""
        wrapperClassName="z-[10050]"
        className="z-[10050] max-w-md p-5"
        onEscapeKeyDown={() => {
          if (!prompt?.saving) {
            onCancel();
          }
        }}
        onPointerDownOutside={() => {
          if (!prompt?.saving) {
            onCancel();
          }
        }}
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>

        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-600 dark:bg-amber-900/40 dark:text-amber-400">
            <AlertTriangle className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-foreground">{title}</h3>
            <p className="mt-1 text-xs text-muted-foreground">{description}</p>
          </div>
        </div>

        {prompt && isBatch && (
          <div className="mt-3 max-h-48 overflow-y-auto rounded-md border border-border bg-muted/40 p-1.5">
            <ul className="space-y-1">
              {prompt.dirtyTabs.map((item) => {
                const { icon: FileIcon, color: iconColor } = getFileIconData(item.name);
                return (
                  <li
                    key={item.id}
                    className="flex items-center gap-2 rounded px-2 py-1 text-xs"
                  >
                    <FileIcon className={cn('h-3.5 w-3.5 shrink-0', iconColor)} aria-hidden="true" />
                    <span className="truncate font-medium text-foreground">{item.name}</span>
                    {item.disambiguation && (
                      <span className="truncate text-[11px] text-muted-foreground">
                        {item.disambiguation}
                      </span>
                    )}
                    {item.rootLabel && (
                      <span className="ml-auto shrink-0 truncate rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                        {item.rootLabel}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {prompt?.error && (
          <p role="alert" className="mt-3 rounded border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300">
            {prompt.error}
          </p>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={prompt?.saving}
            onClick={onCancel}
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={prompt?.saving}
            onClick={onDiscardAndClose}
            className="rounded-md border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/70"
          >
            {discardLabel}
          </button>
          {prompt?.kind !== 'reload' && (
            <button
              type="button"
              disabled={prompt?.saving}
              onClick={() => {
                void onSaveAndClose();
              }}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
            >
              {prompt?.saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              {saveLabel}
            </button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

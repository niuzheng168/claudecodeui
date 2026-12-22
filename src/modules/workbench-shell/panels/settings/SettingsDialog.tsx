import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';

import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn } from '@/shared/utils';

type SettingsDialogProps = {
  title: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
};

/** Used by the settings and admin panels as the frame of their dialogs. Mounted only while open. */
export function SettingsDialog({ title, onClose, children, className }: SettingsDialogProps) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className={cn('max-h-[90dvh] max-w-md overflow-y-auto p-5', className)}>
        <DialogTitle className="not-sr-only mb-3 text-base font-semibold text-foreground">{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  );
}

type SettingsFormDialogProps = {
  title: string;
  submitLabel: string;
  /** Closes the dialog once it resolves, unless with `false`: another one took its place. Its error is shown in the dialog. */
  onSubmit: () => Promise<void | false>;
  onClose: () => void;
  children?: ReactNode;
  /** Another button, left of the usual two. */
  extraAction?: { label: string; disabled?: boolean; run: () => Promise<void> };
  isDanger?: boolean;
};

/** Used by the settings and admin panels for every change that is typed in or asked about first. */
export function SettingsFormDialog({
  title,
  submitLabel,
  onSubmit,
  onClose,
  children,
  extraAction,
  isDanger = false,
}: SettingsFormDialogProps) {
  // Keeps the buttons off while the Portal answers, so nothing is sent twice.
  const [saving, setSaving] = useState(false);
  // Why the Portal refused; the dialog stays open with what was typed.
  const [error, setError] = useState('');

  const run = async (save: () => Promise<void | false>) => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      if (await save() !== false) onClose();
    } catch (cause) {
      setError(errorMessage(cause));
      setSaving(false);
    }
  };

  return (
    <SettingsDialog title={title} onClose={onClose}>
      <form
        className="space-y-3"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void run(onSubmit);
        }}
      >
        {children}
        {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
        <div className="flex items-center gap-2 pt-1">
          {extraAction && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving || extraAction.disabled}
              onClick={() => void run(extraAction.run)}
            >
              {extraAction.label}
            </Button>
          )}
          <span className="flex-1" />
          <Button type="button" variant="outline" size="sm" onClick={onClose}>取消</Button>
          <Button
            type="submit"
            size="sm"
            variant={isDanger ? 'destructive' : 'default'}
            disabled={saving}
            data-testid="settings-dialog-submit"
          >
            {submitLabel}
          </Button>
        </div>
      </form>
    </SettingsDialog>
  );
}

/** Used by the dialogs of the settings and admin panels for one labelled input. */
export function SettingsField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

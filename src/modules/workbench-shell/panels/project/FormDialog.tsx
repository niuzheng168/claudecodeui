import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

import { DialogFrame, selectClass } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { useDialogTask } from '@/modules/workbench-shell/dialogs/useDialogTask';
import { Button } from '@/shared/ui';

type FieldProps = {
  label: string;
  htmlFor: string;
  hint?: ReactNode;
  children: ReactNode;
};

/** A labelled control, with what it means under it. */
export function Field({ label, htmlFor, hint, children }: FieldProps) {
  return (
    <div className="space-y-1">
      <label className="block text-xs text-muted-foreground" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {hint && <p className="text-[11px] leading-relaxed text-muted-foreground">{hint}</p>}
    </div>
  );
}

type SelectFieldProps = {
  id: string;
  label: string;
  value: string;
  options: ReadonlyArray<readonly [value: string, label: string]>;
  onChange: (value: string) => void;
  hint?: ReactNode;
};

export function SelectField({ id, label, value, options, onChange, hint }: SelectFieldProps) {
  return (
    <Field label={label} htmlFor={id} hint={hint}>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)} className={selectClass}>
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
    </Field>
  );
}

type FormDialogProps = {
  title: string;
  submitLabel: string;
  /** Throws to keep the dialog open with the message in it. */
  onSubmit: () => Promise<void> | void;
  onClose: () => void;
  children: ReactNode;
};

/** A dialog of one form: it submits once, closes when that succeeds and shows the error in place when it fails. */
export function FormDialog({ title, submitLabel, onSubmit, onClose, children }: FormDialogProps) {
  const { isBusy, error, run } = useDialogTask();
  const submit = async () => {
    if (isBusy) return;
    // Closed meanwhile, another dialog may be open by now.
    if (await run(async () => onSubmit())) onClose();
  };
  return (
    <DialogFrame
      title={title}
      error={error}
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={
        <>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" size="sm" disabled={isBusy}>
            {isBusy && <Loader2 className="size-3.5 animate-spin" />}
            {submitLabel}
          </Button>
        </>
      }
    >
      {children}
    </DialogFrame>
  );
}

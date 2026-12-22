import { useEffect, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';

import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';

export const textareaClass =
  'w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50';
export const selectClass =
  'h-9 w-full rounded-md border border-input bg-background px-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50';

type DialogFrameProps = {
  title: string;
  onClose: () => void;
  onSubmit?: () => void;
  children: ReactNode;
  /** The buttons; they stay in view while the rest scrolls. */
  footer: ReactNode;
  error?: string;
  /** Takes the focus instead of the first control. */
  focusRef?: RefObject<HTMLElement | null>;
};

/** The frame of every Workbench dialog. Mounted only while its dialog is open. */
export function DialogFrame({ title, onClose, onSubmit, children, footer, error, focusRef }: DialogFrameProps) {
  // A click beside the dialog must not throw away what was typed; Esc and the buttons close it.
  const besideRef = useRef(false);

  useEffect(() => {
    const before = document.activeElement;
    // After the dialog's own focus on its first control, which waits for a frame too.
    const frame = requestAnimationFrame(() => focusRef?.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      if (before instanceof HTMLElement) before.focus();
    };
  }, [focusRef]);

  const handleOpenChange = (open: boolean) => {
    if (!open && !besideRef.current) onClose();
    besideRef.current = false;
  };

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogContent
        aria-label={title}
        className="flex max-h-dvh max-w-xl flex-col overflow-hidden max-sm:rounded-none max-sm:border-x-0 sm:max-h-[88dvh]"
        onPointerDownOutside={() => { besideRef.current = true; }}
      >
        <form
          className="flex min-h-0 flex-col text-sm"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit?.();
          }}
        >
          <DialogTitle className="not-sr-only break-words px-5 pb-3 pt-5 text-base font-semibold text-foreground">{title}</DialogTitle>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 pb-4">{children}</div>
          {error && <p className="break-words border-t border-border px-5 pt-3 text-xs text-destructive" role="alert">{error}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2 px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3">{footer}</div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A labelled control of a dialog. */
export function DialogField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

/** A titled part of a dialog that is not one control. */
export function DialogGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1" role="group" aria-label={label}>
      <p className="text-xs text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

export function DialogHint({ children }: { children: ReactNode }) {
  return <p className="break-words text-xs leading-relaxed text-muted-foreground">{children}</p>;
}

/** What the user lets someone else do, before they do. */
export function DialogWarning({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-foreground">{children}</p>
  );
}

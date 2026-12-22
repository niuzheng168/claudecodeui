import type { ReactNode } from 'react';
import { ChevronRight, MoreHorizontal, SquareCheckBig } from 'lucide-react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { useIsFolded } from '@/modules/workbench-shell/sidebar/SidebarContext';
import { cn } from '@/shared/utils';

/** Used by every list and row of the sidebar that folds. */
export function Caret() {
  return <ChevronRight className="wb-sb-caret" aria-hidden />;
}

type RowButtonProps = {
  label: string;
  title: string;
  onClick: (button: HTMLButtonElement) => void;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  isPressed?: boolean;
  hasMenu?: boolean;
};

/** Used by the sidebar's rows for the buttons at their end. A drag that starts on one is a click, not a drag. */
export function RowButton({ label, title, onClick, children, className, disabled, isPressed, hasMenu }: RowButtonProps) {
  return (
    <button
      type="button"
      className={cn('wb-icon-button wb-sb-action', className)}
      aria-label={label}
      title={title}
      disabled={disabled}
      aria-pressed={isPressed}
      aria-haspopup={hasMenu ? 'menu' : undefined}
      data-row-action=""
      onClick={(event) => onClick(event.currentTarget)}
    >
      {children}
    </button>
  );
}

/** Used by the sidebar's rows to open their menu, which a right-click on the row opens too. */
export function MenuButton(props: Omit<RowButtonProps, 'children' | 'hasMenu'>) {
  return (
    <RowButton {...props} hasMenu>
      <MoreHorizontal className="h-4 w-4" aria-hidden />
    </RowButton>
  );
}

/** Used by lists whose sessions can be ticked. */
export function SelectToggle({ label, isPressed, onClick }: { label: string; isPressed: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className="wb-icon-button wb-sb-select"
      title="选择"
      aria-label={label}
      aria-pressed={isPressed}
      onClick={onClick}
    >
      <SquareCheckBig className="h-[15px] w-[15px]" aria-hidden />
    </button>
  );
}

type SectionProps = {
  /** The key that folds it. */
  list: string;
  title: string;
  /** At the end of its header. */
  action?: ReactNode;
  /** What dropping a session on the header does: `pinned` or `ungrouped`. */
  drop?: string;
  className?: string;
  /** The rows; for one that is only the header of what follows, nothing. */
  children?: ReactNode;
};

/** Used by the sidebar for 置顶, 最近会话, 项目 and its other titled lists. */
export function SidebarSection({ list, title, action, drop, className, children }: SectionProps) {
  const actions = useWorkbenchActions();
  const folded = useIsFolded(list);
  return (
    <section className={cn('wb-sb-section', className)} aria-label={title}>
      <div className="wb-sb-section-line" data-drop={drop}>
        <button
          type="button"
          className="wb-sb-section-toggle"
          aria-expanded={!folded}
          onClick={() => actions.toggleCollapsed(list)}
        >
          <Caret />
          <span>{title}</span>
        </button>
        {action}
      </div>
      {!folded && children}
    </section>
  );
}

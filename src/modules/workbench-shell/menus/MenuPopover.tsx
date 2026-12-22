import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type {
  MenuAt,
  SetMenuLabel,
  WorkbenchMenuEntry,
  WorkbenchMenuHeading,
} from '@/modules/workbench-shell/menus/menuContext';
import { cn } from '@/shared/utils';

export type OpenWorkbenchMenu = {
  id: number;
  at: MenuAt;
  heading: WorkbenchMenuHeading | null;
  items: readonly WorkbenchMenuEntry[];
};

type MenuPopoverProps = {
  menu: OpenWorkbenchMenu;
  onClose: (options?: { restoreFocus?: boolean }) => void;
};

const WINDOW_MARGIN = 8;
const ANCHOR_GAP = 4;

function placeMenu(menu: HTMLElement, { anchor, point }: MenuAt): void {
  const { width, height } = menu.getBoundingClientRect();
  const rect = anchor?.getBoundingClientRect();
  let left = point ? point.x : (rect?.right ?? 0) - width;
  let top = point ? point.y : (rect?.bottom ?? 0) + ANCHOR_GAP;
  // No room below its control: above it.
  if (!point && rect && top + height > window.innerHeight - WINDOW_MARGIN) top = rect.top - height - ANCHOR_GAP;
  left = Math.max(WINDOW_MARGIN, Math.min(left, window.innerWidth - width - WINDOW_MARGIN));
  top = Math.max(WINDOW_MARGIN, Math.min(top, window.innerHeight - height - WINDOW_MARGIN));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

/**
 * Used by `WorkbenchMenuProvider` to show the open menu. Inside the shell's
 * element, whose colors it takes; keyed by the menu, so each one starts afresh.
 */
export function MenuPopover({ menu, onClose }: MenuPopoverProps) {
  const { at, heading, items } = menu;
  const menuRef = useRef<HTMLDivElement | null>(null);
  // What `keepOpen` items say by now instead of what they were opened with, by index.
  const [labels, setLabels] = useState<Readonly<Record<number, { label: string; hint: string }>>>({});

  const labelSetter = (index: number): SetMenuLabel => (label, hint = '') =>
    setLabels((current) => ({ ...current, [index]: { label, hint } }));

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return undefined;
    placeMenu(element, at);
    element.querySelector<HTMLElement>('.wb-menu-item:not(:disabled)')?.focus({ preventScroll: true });
    at.anchor?.setAttribute('aria-expanded', 'true');
    return () => at.anchor?.setAttribute('aria-expanded', 'false');
  }, [at]);

  // Longer labels (an ID that was read) must not push the menu over the window's edge.
  useLayoutEffect(() => {
    if (menuRef.current) placeMenu(menuRef.current, at);
  }, [at, labels]);

  useEffect(() => {
    items.forEach((item, index) => {
      if (item !== 'separator') item.init?.(labelSetter(index));
    });
  }, [items]);

  useEffect(() => {
    const focusItem = (step: (index: number, count: number) => number) => {
      const buttons = [...(menuRef.current?.querySelectorAll<HTMLElement>('.wb-menu-item:not(:disabled)') ?? [])];
      const index = buttons.findIndex((button) => button === document.activeElement);
      buttons[(step(index, buttons.length) + buttons.length) % buttons.length]?.focus();
    };
    // Ahead of everything on the page: Escape closes the menu alone, not the drawer or dialog under it.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') onClose({ restoreFocus: true });
      else if (event.key === 'ArrowDown') focusItem((index) => index + 1);
      else if (event.key === 'ArrowUp') focusItem((index) => (index < 0 ? -1 : index - 1));
      else if (event.key === 'Home') focusItem(() => 0);
      else if (event.key === 'End') focusItem((_, count) => count - 1);
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !at.anchor?.contains(target)) onClose();
    };
    // Only what moves the menu's control away; a chat that scrolls by itself does not.
    const anchorTop = at.anchor?.getBoundingClientRect().top;
    const handleScroll = (event: Event) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (at.anchor ? at.anchor.getBoundingClientRect().top !== anchorTop : target === document) onClose();
    };
    const close = () => onClose();
    window.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', close);
    // A click inside a frame never reaches this document; it takes the focus instead.
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [at, onClose]);

  return createPortal(
    <div
      ref={menuRef}
      className="wb-menu"
      role="menu"
      aria-label={heading?.title}
      onContextMenu={(event) => event.preventDefault()}
    >
      {heading && (
        <div className="wb-menu-header">
          <p className="wb-menu-title" title={heading.title}>{heading.title}</p>
          {heading.detail && <p className="wb-menu-detail" title={heading.detail}>{heading.detail}</p>}
        </div>
      )}
      {items.map((item, index) => {
        if (item === 'separator') return <div key={index} className="wb-menu-separator" role="separator" />;
        const label = labels[index]?.label ?? item.label;
        const hint = labels[index] ? labels[index].hint : item.hint;
        return (
          <button
            key={index}
            type="button"
            role="menuitem"
            className={cn('wb-menu-item', item.danger && 'is-danger')}
            disabled={item.disabled}
            onClick={() => {
              if (!item.keepOpen) onClose();
              void item.run?.(labelSetter(index));
            }}
          >
            <span className="wb-menu-label">{label}</span>
            {hint && <span className="wb-menu-hint" title={hint}>{hint}</span>}
          </button>
        );
      })}
    </div>,
    document.querySelector('.wb-shell') ?? document.body,
  );
}

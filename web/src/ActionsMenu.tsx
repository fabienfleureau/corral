// Overflow menu for secondary row actions. The popover owns light dismiss and
// the top layer; browsers without Popover get a hidden div positioned from the
// trigger, matching the snooze picker's fallback.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export type ActionItem = {
  label: string;
  onSelect: () => void;
  title?: string;
  disabled?: boolean;
};

function positionFallback(trigger: HTMLElement, menu: HTMLElement) {
  const tr = trigger.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  const margin = 8;
  const gap = 6;
  const below = tr.bottom + gap;
  const top = below + mr.height <= window.innerHeight - margin
    ? below
    : Math.max(margin, tr.top - mr.height - gap);
  const left = Math.min(
    Math.max(margin, tr.left),
    Math.max(margin, window.innerWidth - mr.width - margin),
  );
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
}

export function ActionsMenu({ items, label = "More", title = "More actions", disabled = false }: { items: ActionItem[]; label?: string; title?: string; disabled?: boolean }) {
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const supportsPopover = typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu || !supportsPopover) return;
    const onToggle = (event: Event) => {
      const nextOpen = (event as ToggleEvent).newState === "open";
      setOpen(nextOpen);
      if (nextOpen && !CSS.supports("position-area: block-end") && triggerRef.current) {
        positionFallback(triggerRef.current, menu);
      }
    };
    menu.addEventListener("toggle", onToggle);
    return () => menu.removeEventListener("toggle", onToggle);
  }, [supportsPopover]);

  useEffect(() => {
    if (!disabled) return;
    if (supportsPopover) {
      const menu = menuRef.current;
      if (menu?.matches(":popover-open")) menu.hidePopover();
    } else {
      setOpen(false);
    }
  }, [disabled, supportsPopover]);

  const close = () => {
    if (supportsPopover) {
      const menu = menuRef.current;
      if (menu?.matches(":popover-open")) menu.hidePopover();
    } else {
      setOpen(false);
    }
  };

  const select = (item: ActionItem) => {
    close();
    item.onSelect();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="btn actions-menu-trigger"
        disabled={disabled || items.length === 0}
        title={title}
        aria-expanded={open}
        aria-controls={menuId}
        {...(supportsPopover
          ? { popoverTarget: menuId }
          : { onClick: () => setOpen((v) => !v) })}
      >
        {label}
        <svg className="actions-menu-caret" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <div
        ref={menuRef}
        id={menuId}
        className="actions-menu"
        role="group"
        aria-label={title}
        {...(supportsPopover ? { popover: "auto" } : { hidden: !open })}
      >
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            className="actions-menu-item"
            title={item.title}
            disabled={item.disabled}
            onClick={() => select(item)}
          >
            {item.label}
          </button>
        ))}
      </div>
    </>
  );
}

/** Status text kept outside a menu: a menu item is hidden as soon as it runs. */
export function ActionStatus({ children }: { children: ReactNode }) {
  return <span className="visually-hidden" role="status">{children}</span>;
}

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

export type PopoverProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: (props: { ref: (node: HTMLElement | null) => void; 'aria-expanded': boolean; 'aria-haspopup': boolean; onClick: () => void }) => ReactNode;
  children: ReactNode;
  align?: 'start' | 'end' | undefined;
  className?: string | undefined;
  label?: string | undefined;
};

/**
 * Source-owned popover: Escape/outside close, focus moves into the panel on
 * open and returns to the trigger on close. Clips to the viewport, never to
 * a scroll container.
 */
export function Popover({ open, onOpenChange, trigger, children, align = 'end', className, label }: PopoverProps) {
  const [panelNode, setPanelNode] = useState<HTMLElement | null>(null);
  const triggerNode = useRef<HTMLElement | null>(null);
  const labelId = useId();
  const setTriggerRef = (node: HTMLElement | null) => { triggerNode.current = node; };

  useEffect(() => {
    if (!open) return;
    const panel = panelNode;
    const first = panel?.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    (first ?? panel)?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onOpenChange(false);
        triggerNode.current?.focus();
      }
      if (event.key === 'Tab' && panel) {
        const focusables = Array.from(panel.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')).filter((el) => !el.hasAttribute('disabled'));
        if (focusables.length === 0) return;
        const firstEl = focusables[0]!;
        const lastEl = focusables[focusables.length - 1]!;
        if (event.shiftKey && document.activeElement === firstEl) {
          event.preventDefault();
          lastEl.focus();
        } else if (!event.shiftKey && document.activeElement === lastEl) {
          event.preventDefault();
          firstEl.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, panelNode, onOpenChange]);

  return (
    <>
      {trigger({ ref: setTriggerRef, 'aria-expanded': open, 'aria-haspopup': true, onClick: () => onOpenChange(!open) })}
      {open ? (
        <div
          ref={setPanelNode}
          role="dialog"
          aria-modal="false"
          aria-label={label}
          aria-labelledby={label ? undefined : labelId}
          className={`ui-popover ui-popover--${align} ${className ?? ''}`.trim()}
          onMouseDown={(event) => { if (event.target === event.currentTarget) return; }}
        >
          <span id={labelId} hidden>{label}</span>
          {children}
        </div>
      ) : null}
    </>
  );
}

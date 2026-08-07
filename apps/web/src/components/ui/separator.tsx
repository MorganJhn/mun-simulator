import { type ReactNode } from 'react';

/** Horizontal or vertical divider (ui-revamp §5.2). */
export function Separator({ orientation = 'horizontal', className }: { orientation?: 'horizontal' | 'vertical' | undefined; className?: string | undefined }) {
  return <div role="separator" aria-orientation={orientation} className={`ui-separator ui-separator--${orientation} ${className ?? ''}`.trim()} />;
}

/** Scroll container with a class; the browser provides the scrolling behavior. */
export function ScrollArea({ className, children, ariaLabel }: { className?: string | undefined; children: ReactNode; ariaLabel?: string | undefined }) {
  return (
    <div className={`ui-scroll-area ${className ?? ''}`.trim()} role={ariaLabel ? 'region' : undefined} aria-label={ariaLabel}>
      {children}
    </div>
  );
}

/** Disclosure with a labelled toggle (used by step groups, panels, forms). */
export function Collapsible({ open, onOpenChange, trigger, children, triggerLabel }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactNode;
  children: ReactNode;
  triggerLabel?: string | undefined;
}) {
  return (
    <div className="ui-collapsible" data-open={open ? 'true' : 'false'}>
      <button
        type="button"
        className="ui-collapsible__trigger"
        aria-expanded={open}
        aria-label={triggerLabel}
        onClick={() => onOpenChange(!open)}
      >
        {trigger}
      </button>
      {open ? <div className="ui-collapsible__content">{children}</div> : null}
    </div>
  );
}

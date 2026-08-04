import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import type { ReactNode } from 'react';

/** Status dot with operational color. */
export function StatusDot({ status }: { status: string | undefined }) {
  return <span className={`status-dot status-dot--${status ?? 'idle'}`} aria-hidden="true" />;
}

/** Soft categorical badge. */
export function Badge({ kind, children }: { kind: 'provider' | 'mock' | 'public' | 'debug'; children: ReactNode }) {
  return <span className={`badge badge--${kind}`}>{children}</span>;
}

/** Small uppercase eyebrow label. */
export function Kicker({ children }: { children: ReactNode }) {
  return <span className="kicker">{children}</span>;
}

/** Accessible hover/focus tooltip. */
export function Tip({ label, down = false, align = 'center', children }: { label: string; down?: boolean; align?: 'center' | 'right'; children: ReactNode }) {
  const id = useId();
  const alignClass = align === 'right' ? ' tip--right' : '';
  return (
    <span className={`tip${down ? ' tip--down' : ''}${alignClass}`}>
      <span aria-describedby={id}>{children}</span>
      <span className="tip__bubble" id={id} role="tooltip">{label}</span>
    </span>
  );
}

export type MenuItem = {
  label: string;
  icon?: ReactNode;
  hint?: string;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
};

/** Popover menu with Escape/outside-click close and focus restore. */
export function Menu({ label, items, align = 'right', icon }: {
  label: string;
  items: MenuItem[];
  align?: 'left' | 'right';
  icon?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const first = menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
    first?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); }
    };
    const onDown = (event: MouseEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown);
      triggerRef.current?.focus();
    };
  }, [open]);

  return (
    <div className="menu-anchor" ref={anchorRef}>
      <button type="button" className="btn btn--ghost" ref={triggerRef} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {icon}{label}<ChevronDown size={14} />
      </button>
      {open ? (
        <div className={`menu${align === 'left' ? ' menu--down-left' : ''}`} role="menu" ref={menuRef}>
          {items.map((item, index) => (
            <button
              type="button"
              role="menuitem"
              key={`${item.label}-${index}`}
              className="menu__item"
              disabled={item.disabled}
              onClick={() => { setOpen(false); item.onClick(); }}
            >
              {item.icon ?? null}{item.label}
              {item.hint ? <kbd style={{ marginLeft: 'auto', fontFamily: 'var(--font-mono)', fontSize: 10, color: 'var(--text-tertiary)' }}>{item.hint}</kbd> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Empty state block. */
export function EmptyState({ icon, title, text }: { icon?: ReactNode; title: string; text?: string }) {
  return (
    <div className="empty">
      {icon ?? null}
      <h3>{title}</h3>
      {text ? <p>{text}</p> : null}
    </div>
  );
}

/** Geometry-matched loading rows. */
export function SkeletonRows({ rows = 5, narrow = false }: { rows?: number; narrow?: boolean }) {
  return (
    <div className="skeleton" aria-label="Loading">
      {Array.from({ length: rows }, (_, index) => <span key={index} className={`skeleton__row${narrow ? ' skeleton__row--narrow' : ''}`} />)}
    </div>
  );
}

export type DefRow = {
  dt: string;
  dd: ReactNode;
  mono?: boolean;
  title?: string;
};

/** Definition list with aligned label/value rows. */
export function DefRows({ rows }: { rows: DefRow[] }) {
  return (
    <dl className="def-rows">
      {rows.map((row) => (
        <div className="def-row" key={row.dt}>
          <dt>{row.dt}</dt>
          <dd className={row.mono ? 'mono' : undefined} title={row.title}>{row.dd}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Context utilization meter with 70/80/90 threshold ticks. */
export function ContextMeter({ pct, level }: { pct: number; level: string }) {
  const fillClass = level === 'hard_stop' ? 'meter__fill--stop' : level === 'compact' ? 'meter__fill--compact' : level === 'warning' ? 'meter__fill--watch' : '';
  return (
    <div className="meter" role="img" aria-label={`Context utilization ${Math.round(pct)} percent`}>
      <div className="meter__track">
        <span className={`meter__fill ${fillClass}`} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
        <span className="meter__ticks" aria-hidden="true">
          <span className="meter__tick meter__tick--70" /><span className="meter__tick meter__tick--80" /><span className="meter__tick meter__tick--90" />
        </span>
      </div>
    </div>
  );
}

/** Close icon button (shared by drawers). */
export function CloseButton({ onClick, label = 'Close' }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" className="btn btn--icon" aria-label={label} onClick={onClick}><X size={16} /></button>
  );
}

import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import {
  ChevronDown, ChevronLeft, ChevronRight, Copy, Download,
  Info, OctagonAlert, Search, TriangleAlert, WrapText, X,
} from 'lucide-react';
import { copyText } from '../lib.js';

// ---------------------------------------------------------------------------
// Status / badges
// ---------------------------------------------------------------------------

export type StatusTone = 'neutral' | 'active' | 'success' | 'warning' | 'danger' | 'debug';

/** Status dot with operational color. */
export function StatusDot({ status }: { status: string | undefined }) {
  return <span className={`status-dot status-dot--${status ?? 'idle'}`} aria-hidden="true" />;
}

/** Semantic status: 6 px dot + label; pill variant only inline in dense prose (directive §6.1). */
export function StatusIndicator({ tone = 'neutral', label, detail, pill = false }: { tone?: StatusTone | undefined; label?: string | undefined; detail?: ReactNode | undefined; pill?: boolean }) {
  return (
    <span className={`status-ind${pill ? ' status-ind--pill' : ''}`}>
      <span className={`status-ind__dot status-ind__dot--${tone}`} aria-hidden="true" />
      {label ? <span className="status-ind__label">{label}</span> : null}
      {detail ? <span className="status-ind__detail">{detail}</span> : null}
    </span>
  );
}

/** Mode tag: subtle background, no outline (directive §5.1). */
export function Badge({ kind, tone, children }: { kind: 'provider' | 'mock' | 'public' | 'debug'; tone?: StatusTone; children: ReactNode }) {
  const toneClass = tone ? ` badge--tone-${tone}` : '';
  return <span className={`badge badge--${kind}${toneClass}`}>{children}</span>;
}

// ---------------------------------------------------------------------------
// Section / SectionHeader / Surface / PageHeader
// ---------------------------------------------------------------------------

/** Spacing-and-typography section; no border box by default. */
export function Section({ title, description, trailing, children }: { title?: ReactNode; description?: ReactNode; trailing?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      {title !== undefined || trailing !== undefined ? (
        <header className="section__head">
          <div className="section__titles">
            {title !== undefined ? <h3 className="section__title">{title}</h3> : null}
            {description !== undefined ? <p className="section__desc">{description}</p> : null}
          </div>
          {trailing !== undefined ? <div className="section__trailing">{trailing}</div> : null}
        </header>
      ) : null}
      {children}
    </section>
  );
}

/** Subsection header (directive §6.3): 14 px semibold, no card. */
export function SectionHeader({ title, detail, trailing }: { title: ReactNode; detail?: ReactNode; trailing?: ReactNode }) {
  return (
    <header className="subsection">
      <span className="subsection__title">{title}</span>
      {detail !== undefined ? <span className="subsection__detail">{detail}</span> : null}
      {trailing !== undefined ? <span className="subsection__trailing">{trailing}</span> : null}
    </header>
  );
}

/** Bounded content block: white, 1 px line border, 2 px radius, no shadow. */
export function Surface({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={`surface${className ? ` ${className}` : ''}`}>{children}</div>;
}

/** Document-route page header (directive §6.2): eyebrow / title + actions / one-line summary. */
export function PageHeader({ eyebrow, title, description, actions }: { eyebrow?: string; title: string; description?: string; actions?: ReactNode }) {
  return (
    <header className="page-header">
      <div className="page-header__titles">
        {eyebrow ? <span className="page-header__eyebrow">{eyebrow}</span> : null}
        <h1>{title}</h1>
        {description ? <p>{description}</p> : null}
      </div>
      {actions ? <div className="page-header__actions">{actions}</div> : null}
    </header>
  );
}

// ---------------------------------------------------------------------------
// DefinitionList
// ---------------------------------------------------------------------------

export type DefItem = {
  term: ReactNode;
  detail: ReactNode;
  mono?: boolean;
  copy?: string;
  wide?: boolean;
};

/** Aligned label/value rows; 160 px label column, 36 px min rows (directive §6.4). */
export function DefinitionList({ items, variant = 'standard', columns = 1 }: { items: DefItem[]; variant?: 'standard' | 'compact'; columns?: 1 | 2 }) {
  return (
    <dl className={`definition-list definition-list--${variant}${columns === 2 ? ' definition-list--cols' : ''}`}>
      {items.map((item, index) => (
        <div className={`definition-list__row${item.wide ? ' definition-list__row--wide' : ''}`} key={index}>
          <dt>{item.term}</dt>
          <dd>
            {item.mono ? <span className="mono">{item.detail}</span> : item.detail}
            {item.copy ? (
              <button
                type="button"
                className="copy-btn"
                aria-label={`Copy ${String(item.term)}`}
                title="Copy"
                onClick={() => void copyText(item.copy as string).catch(() => undefined)}
              >
                <Copy size={12} />
              </button>
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

// ---------------------------------------------------------------------------
// Metric
// ---------------------------------------------------------------------------

/** One factual number + label; use at most four in a group. */
export function Metric({ label, value, tone }: { label: string; value: ReactNode; tone?: StatusTone }) {
  const toneClass = tone ? ` metric--${tone}` : '';
  return (
    <div className={`metric${toneClass}`}>
      <span className="metric__label">{label}</span>
      <span className="metric__value">{value}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// SegmentedControl / Tabs / Toolbar
// ---------------------------------------------------------------------------

export function SegmentedControl<T extends string>({ options, value, onChange, ariaLabel }: {
  options: Array<{ value: T; label: ReactNode; icon?: ReactNode }>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
}) {
  return (
    <div className="seg" role="group" aria-label={ariaLabel}>
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          className={`seg__btn${value === option.value ? ' is-active' : ''}`}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.icon}{option.label}
        </button>
      ))}
    </div>
  );
}

export type LocalTab = { id: string; label: ReactNode; count?: number };

/** Sibling-content tabs within one object/destination: underline style only. */
export function Tabs({ tabs, active, onChange, ariaLabel }: {
  tabs: LocalTab[];
  active: string;
  onChange: (id: string) => void;
  ariaLabel: string;
}) {
  return (
    <nav className="local-tabs" aria-label={ariaLabel}>
      {tabs.map((tab) => (
        <button
          type="button"
          key={tab.id}
          className={`local-tab${active === tab.id ? ' is-active' : ''}`}
          aria-current={active === tab.id ? 'page' : undefined}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
          {tab.count !== undefined ? <span className="local-tab__count">{tab.count}</span> : null}
        </button>
      ))}
    </nav>
  );
}

export function Toolbar({ children, right }: { children?: ReactNode; right?: ReactNode }) {
  return (
    <div className="toolbar">
      <div className="toolbar__left">{children}</div>
      {right !== undefined ? <div className="toolbar__right">{right}</div> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// InlineNotice / EmptyState / skeletons
// ---------------------------------------------------------------------------

/** In-flow notice: icon + title + one sentence (directive §6.9). Never floats. */
export function InlineNotice({ tone = 'neutral', icon, title, children }: { tone?: 'neutral' | 'warning' | 'danger' | 'info' | 'history'; icon?: ReactNode; title: string; children?: ReactNode }) {
  const fallback = tone === 'warning' ? <TriangleAlert size={16} /> : tone === 'danger' ? <OctagonAlert size={16} /> : tone === 'history' ? <Info size={16} /> : <Info size={16} />;
  return (
    <div className={`inline-notice${tone !== 'neutral' ? ` inline-notice--${tone}` : ''}`}>
      <span className="inline-notice__icon">{icon ?? fallback}</span>
      <div className="inline-notice__body">
        <span className="inline-notice__title">{title}</span>
        {children ? <p className="inline-notice__text">{children}</p> : null}
      </div>
    </div>
  );
}

/** Empty state aligned to the top third of the region, ≤360 px (directive §6.11). */
export function EmptyState({ icon, title, text, action }: { icon?: ReactNode; title: string; text?: string; action?: ReactNode }) {
  return (
    <div className="empty">
      {icon ? <div className="empty__icon">{icon}</div> : null}
      <h3>{title}</h3>
      {text ? <p>{text}</p> : null}
      {action ? <div className="empty__action">{action}</div> : null}
    </div>
  );
}

/** Geometry-matched loading rows (directive §17.4). */
export function SkeletonRows({ rows = 5, narrow = false }: { rows?: number; narrow?: boolean }) {
  return (
    <div className="skeleton" aria-label="Loading">
      {Array.from({ length: rows }, (_, index) => <span key={index} className={`skeleton__row${narrow ? ' skeleton__row--narrow' : ''}`} />)}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Menu / Tip
// ---------------------------------------------------------------------------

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
    // Capture the trigger node now: the cleanup must restore focus to the
    // element that was mounted when the menu opened, not whatever the ref
    // points at after the menu unmounts.
    const trigger = triggerRef.current;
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
      trigger?.focus();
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
              className={`menu__item${item.danger ? ' menu__item--danger' : ''}`}
              disabled={item.disabled}
              onClick={() => { setOpen(false); item.onClick(); }}
            >
              {item.icon ?? null}{item.label}
              {item.hint ? <kbd style={{ marginLeft: 'auto', fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>{item.hint}</kbd> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Accessible hover/focus tooltip (400-600 ms delay, directive §17.3). */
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

/** Close icon button (shared by drawers/dialogs). */
export function CloseButton({ onClick, label = 'Close' }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" className="btn btn--icon" aria-label={label} onClick={onClick}><X size={16} /></button>
  );
}

// ---------------------------------------------------------------------------
// UtilizationBar
// ---------------------------------------------------------------------------

export function UtilizationBar({ pct, level, ceilingLabel, max = 100 }: {
  pct: number;
  level: string;
  ceilingLabel?: string;
  max?: number;
}) {
  const fillClass = level === 'hard_stop' ? 'util__fill--stop' : level === 'compact' ? 'util__fill--compact' : level === 'warning' ? 'util__fill--watch' : '';
  const clamped = Math.min(max, Math.max(0, pct));
  return (
    <div className="util" role="img" aria-label={`Context utilization ${clamped.toFixed(1)} percent`}>
      <div className="util__track">
        <span className={`util__fill ${fillClass}`} style={{ width: `${clamped}%` }} />
        <span className="util__ticks" aria-hidden="true">
          <span className="util__tick util__tick--70" /><span className="util__tick util__tick--80" /><span className="util__tick util__tick--90" />
        </span>
      </div>
      {ceilingLabel ? <span className="util__cap">{ceilingLabel}</span> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// VirtualList (fixed row height)
// ---------------------------------------------------------------------------

export function VirtualList<T>({ rows, rowHeight, overscan = 8, renderRow, empty }: {
  rows: T[];
  rowHeight: number;
  overscan?: number;
  renderRow: (row: T, index: number) => ReactNode;
  empty?: ReactNode;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(0);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) setViewportH(entry.contentRect.height);
    });
    observer.observe(el);
    setViewportH(el.clientHeight);
    return () => observer.disconnect();
  }, []);

  const total = rows.length * rowHeight;
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const end = Math.min(rows.length, Math.ceil((scrollTop + viewportH) / rowHeight) + overscan);
  const visible = rows.slice(start, end);

  if (rows.length === 0) {
    return <div className="virtual-list" ref={viewportRef}>{empty}</div>;
  }

  const handleScroll = () => {
    const el = viewportRef.current;
    if (el) setScrollTop(el.scrollTop);
  };

  return (
    <div className="virtual-list" ref={viewportRef} onScroll={handleScroll} style={{ overflowY: 'auto' }}>
      <div style={{ height: total, position: 'relative' }}>
        {visible.map((row, offset) => (
          <div key={offset} style={{ position: 'absolute', top: (start + offset) * rowHeight, left: 0, right: 0, height: rowHeight }}>
            {renderRow(row, start + offset)}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modal primitives: SideSheet / Dialog
// ---------------------------------------------------------------------------

function useModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const restoreRef = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    restoreRef.current = document.activeElement as HTMLElement | null;
    const root = document.getElementById('root');
    const previousOverflow = root?.style.overflow ?? '';
    if (root) root.style.overflow = 'hidden';
    // Move focus into the panel so the trap is effective from the first Tab.
    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    (first ?? panel)?.focus();
    const close = onCloseRef.current;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close();
      }
      if (event.key === 'Tab') {
        const panel = panelRef.current;
        if (!panel) return;
        const focusables = Array.from(panel.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')).filter((el) => !el.hasAttribute('disabled'));
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (root) root.style.overflow = previousOverflow;
      restoreRef.current?.focus();
    };
  }, [open]);

  return { panelRef };
}

/** Shared right-side sheet (directive §6.10). Header 52 px; body scrolls; footer only when it has actions. */
export function SideSheet({ open, onClose, title, subtitle, width = 520, maxWidth = 640, footer, children, level = 1 }: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  width?: number;
  maxWidth?: number;
  footer?: ReactNode;
  children: ReactNode;
  level?: 1 | 2;
}) {
  const { panelRef } = useModal({ open, onClose });
  const titleId = useId();
  if (!open) return null;
  const style: CSSProperties = { width: `min(${maxWidth}px, ${width}px, 94vw)` };
  return (
    <>
      <div className="sheet-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} />
      <section
        ref={panelRef}
        className={`side-sheet side-sheet--lvl${level}`}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : undefined}
        aria-labelledby={typeof title === 'string' ? undefined : titleId}
        style={style}
      >
        <header className="side-sheet__header">
          <div className="side-sheet__titles">
            <h2 id={titleId}>{title}</h2>
            {subtitle ? <div className="side-sheet__subtitle">{subtitle}</div> : null}
          </div>
          <CloseButton onClick={onClose} label="Close" />
        </header>
        <div className="side-sheet__body">{children}</div>
        {footer ? <footer className="side-sheet__footer">{footer}</footer> : null}
      </section>
    </>
  );
}

/** Centered dialog (command palette, confirmations, small decisions). */
export function Dialog({ open, onClose, label, width = 600, className, children }: {
  open: boolean;
  onClose: () => void;
  label: string;
  width?: number;
  className?: string;
  children: ReactNode;
}) {
  const { panelRef } = useModal({ open, onClose });
  if (!open) return null;
  return (
    <>
      <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} />
      <section ref={panelRef} className={`dialog${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-label={label} style={{ width: `min(${width}px, 92vw)` }}>
        {children}
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------
// DataTable (directive §6.5)
// ---------------------------------------------------------------------------

export type TableColumn<T> = {
  key: string;
  header: ReactNode;
  render: (row: T) => ReactNode;
  /** CSS grid track, e.g. "96px" or "minmax(220px, 1.4fr)". */
  width: string;
  align?: 'left' | 'right';
  /** Hide below 1440 / 1200 px. */
  hide?: 'lg' | 'md';
  className?: string;
};

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** Grid-based data table: white surface, 1 px border, sticky header, 44 px rows (36 dense). */
export function DataTable<T>({ columns, rows, rowKey, onRowClick, selectedKey, empty, dense = false, rowClassName }: {
  columns: TableColumn<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  onRowClick?: (row: T) => void;
  selectedKey?: string | undefined;
  empty?: ReactNode;
  dense?: boolean;
  rowClassName?: (row: T) => string | undefined;
}) {
  const wide = useMediaQuery('(min-width: 1440px)');
  const desktop = useMediaQuery('(min-width: 1200px)');
  const visible = useMemo(
    () => columns.filter((column) => (column.hide === 'lg' ? wide : column.hide === 'md' ? desktop : true)),
    [columns, wide, desktop],
  );

  if (rows.length === 0) {
    return <>{empty ?? null}</>;
  }
  const tracks = visible.map((column) => column.width).join(' ');
  const cellClass = (column: TableColumn<T>) => `${column.align === 'right' ? ' aligned-right' : ''}${column.className ?? ''}`;
  return (
    <div className="data-table-wrap">
      <div className={`data-table${dense ? ' data-table--dense' : ''}`} style={{ gridTemplateColumns: tracks }}>
        <div className="data-table__head" role="row">
          {visible.map((column) => (
            <div key={column.key} role="columnheader" className={`data-table__cell${cellClass(column)}`}>{column.header}</div>
          ))}
        </div>
        {rows.map((row) => {
          const key = rowKey(row);
          const selected = selectedKey !== undefined && key === selectedKey;
          return (
            <div
              key={key}
              role="row"
              className={`data-table__row${selected ? ' is-selected' : ''}${onRowClick ? ' is-selectable' : ''}${rowClassName?.(row) ?? ''}`}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
              tabIndex={onRowClick ? 0 : undefined}
              onKeyDown={onRowClick ? (event) => {
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onRowClick(row); }
              } : undefined}
              aria-selected={selected || undefined}
            >
              {visible.map((column) => (
                <div key={column.key} role="cell" className={`data-table__cell${cellClass(column)}`}>{column.render(row)}</div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// CodeViewer (directive §12.4)
// ---------------------------------------------------------------------------

const JSON_RE = /("(?:\\.|[^"\\])*")(\s*:)?|\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b(true|false|null)\b/g;

/** Build highlighted React spans from a JSON string (safe: no innerHTML). */
function highlightJson(source: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  JSON_RE.lastIndex = 0;
  while ((match = JSON_RE.exec(source)) !== null) {
    if (match.index > last) nodes.push(source.slice(last, match.index));
    if (match[3] !== undefined) {
      nodes.push(<span key={key++} className="jx-jnum">{match[3]}</span>);
    } else if (match[4] !== undefined) {
      nodes.push(<span key={key++} className={`jx-${match[4] === 'null' ? 'jnull' : 'jbool'}`}>{match[4]}</span>);
    } else if (match[2] !== undefined) {
      nodes.push(<span key={key++} className="jx-jkey">{match[1]}</span>);
      nodes.push(<span key={key++} className="jx-jpunct">:</span>);
    } else {
      nodes.push(<span key={key++} className="jx-jstr">{match[1]}</span>);
    }
    last = match.index + match[0].length;
  }
  if (last < source.length) nodes.push(source.slice(last));
  return nodes;
}

export function CodeViewer({ open, onClose, title, kind, value }: {
  open: boolean;
  onClose: () => void;
  title: string;
  kind?: string;
  value: string;
}) {
  const { panelRef } = useModal({ open, onClose });
  const [wrap, setWrap] = useState(true);
  const [format, setFormat] = useState<'formatted' | 'raw'>('formatted');
  const [query, setQuery] = useState('');
  const [matchCount, setMatchCount] = useState(0);
  const [current, setCurrent] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const labeled = useMediaQuery('(min-width: 1400px)');
  const wide = useMediaQuery('(min-width: 1200px)');

  const text = useMemo(() => {
    if (format === 'raw') return value;
    try {
      return JSON.stringify(JSON.parse(value) as unknown, null, 2);
    } catch {
      return value;
    }
  }, [value, format]);

  useEffect(() => {
    if (!open) return;
    setQuery(''); setCurrent(0); setMatchCount(0);
  }, [open, value]);

  const runSearch = (delta: number) => {
    const body = bodyRef.current;
    if (!body) return;
    const marks = Array.from(body.querySelectorAll('mark'));
    if (marks.length === 0) {
      setMatchCount(0);
      return;
    }
    setMatchCount(marks.length);
    const next = (current + delta + marks.length) % marks.length;
    marks[next]?.scrollIntoView({ block: 'center' });
    setCurrent(next);
  };

  if (!open) return null;

  const display = query.trim() === '' ? text : text.split(query).join(`\u0001${query}\u0001`);
  const segments = query.trim() === '' ? [text] : text.split(query);

  return (
    <>
      <div className="modal-backdrop modal-backdrop--code" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} />
      <section ref={panelRef} className="code-sheet" role="dialog" aria-modal="true" aria-label={title} style={{ width: wide ? 'min(860px, 100vw)' : '100vw' }}>
        <header className="code-sheet__header">
          <div className="code-sheet__titles">
            <h2>{title}</h2>
            {kind ? <span className="code-sheet__kind mono">{kind}</span> : null}
          </div>
          <div className="code-sheet__tools">
            <div className="code-search">
              <Search size={14} />
              <input
                ref={searchRef}
                value={query}
                onChange={(event) => { setQuery(event.target.value); setCurrent(0); }}
                onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
                  if (event.key === 'Enter') { event.preventDefault(); runSearch(1); }
                }}
                placeholder="Search"
                aria-label="Search in code"
              />
              {query !== '' && matchCount > 0 ? <span className="code-search__count">{current + 1}/{matchCount}</span> : null}
              <button type="button" className="btn btn--icon" aria-label="Previous match" title="Previous match" onClick={() => runSearch(-1)} disabled={query === ''}><ChevronLeft size={14} /></button>
              <button type="button" className="btn btn--icon" aria-label="Next match" title="Next match" onClick={() => runSearch(1)} disabled={query === ''}><ChevronRight size={14} /></button>
            </div>
            <button type="button" className="btn btn--sm" aria-pressed={wrap} title="Toggle wrap" onClick={() => setWrap((value) => !value)}><WrapText size={14} />{labeled ? 'Wrap' : ''}</button>
            <div className="seg">
              <button type="button" className={`seg__btn${format === 'formatted' ? ' is-active' : ''}`} aria-pressed={format === 'formatted'} onClick={() => setFormat('formatted')}>Formatted</button>
              <button type="button" className={`seg__btn${format === 'raw' ? ' is-active' : ''}`} aria-pressed={format === 'raw'} onClick={() => setFormat('raw')}>Raw</button>
            </div>
            <button type="button" className="btn btn--sm" title="Copy" onClick={() => void copyText(text).catch(() => undefined)}><Copy size={14} />{labeled ? 'Copy' : ''}</button>
            <button
              type="button"
              className="btn btn--sm"
              title="Download"
              onClick={() => {
                const blob = new Blob([text], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = `${title.replace(/\s+/g, '-').toLowerCase()}.json`;
                link.click();
                URL.revokeObjectURL(url);
              }}
            ><Download size={14} />{labeled ? 'Download' : ''}</button>
            <CloseButton onClick={onClose} />
          </div>
        </header>
        <div className="code-sheet__body" ref={bodyRef}>
          {text.trim() === '' ? (
            <div className="code-sheet__empty">
              <EmptyState icon={<Search size={20} />} title="No payload was recorded" text={`This ${title.toLowerCase()} has no content.`} />
            </div>
          ) : (
            <pre className={`code-sheet__pre${wrap ? ' is-wrap' : ''}`} aria-label="Code">
              {segments.map((segment, index) => (
                <span key={index}>
                  {highlightJson(segment)}
                  {index < segments.length - 1 ? <mark className="code-hit">{query.trim()}</mark> : null}
                </span>
              ))}
            </pre>
          )}
        </div>
        <footer className="code-sheet__footer">
          <span className="code-sheet__meta mono">{display.length.toLocaleString()} characters</span>
          <span className="code-sheet__meta">JSON</span>
          <span className="code-sheet__meta">UTF-8</span>
        </footer>
      </section>
    </>
  );
}

export type { CSSProperties };
export type { RefObject };

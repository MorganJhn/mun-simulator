import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Search } from 'lucide-react';
import { Input } from './input.js';

export type CommandItem = {
  id: string;
  label: ReactNode;
  description?: string | undefined;
  keywords?: string[] | undefined;
  onSelect: () => void;
  icon?: ReactNode | undefined;
  disabled?: boolean | undefined;
};

export type CommandPaletteListProps = {
  items: CommandItem[];
  onSelect: (item: CommandItem) => void;
  ariaLabel: string;
};

/** Command palette body: search field + filtered list with arrow navigation. */
export function CommandList({ items, onSelect, ariaLabel }: CommandPaletteListProps) {
  const listId = useId();
  const activeRef = useRef<number>(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]')).filter((el) => !el.hasAttribute('disabled'));
    const active = Math.min(activeRef.current, Math.max(0, rows.length - 1));
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      if (rows.length === 0) return;
      const next = event.key === 'ArrowDown' ? Math.min(rows.length - 1, active + 1) : Math.max(0, active - 1);
      activeRef.current = next;
      rows[next]?.focus();
    };
    list.addEventListener('keydown', onKey);
    return () => list.removeEventListener('keydown', onKey);
  }, [items]);

  return (
    <div ref={listRef} className="ui-command__list" role="listbox" aria-label={ariaLabel} id={listId}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="option"
          className="ui-command__item"
          disabled={item.disabled}
          onClick={() => onSelect(item)}
          onFocus={() => { activeRef.current = items.findIndex((candidate) => candidate.id === item.id); }}
          tabIndex={-1}
        >
          {item.icon ? <span className="ui-command__item-icon" aria-hidden="true">{item.icon}</span> : null}
          <span className="ui-command__item-label">{item.label}</span>
          {item.description ? <span className="ui-command__item-description">{item.description}</span> : null}
        </button>
      ))}
      {items.length === 0 ? <div className="ui-command__empty">No matches</div> : null}
    </div>
  );
}

export function CommandSearch({ value, onValueChange, placeholder, ariaLabel }: {
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string | undefined;
  ariaLabel: string;
}) {
  return (
    <div className="ui-command__search">
      <Search size={15} className="ui-command__search-icon" aria-hidden="true" />
      <Input type="search" value={value} onChange={(event) => onValueChange(event.target.value)} placeholder={placeholder} aria-label={ariaLabel} className="ui-command__search-input" />
    </div>
  );
}

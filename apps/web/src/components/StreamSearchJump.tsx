import { useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type Ref } from 'react';
import { CornerDownLeft, Search, X } from 'lucide-react';
import type { ProceedingsFlatRow } from './workspace/ProceedingsStream.js';
import '../styles/workspace.css';

export type StreamSearchJumpHandle = { focusInput: () => void };

export type StreamSearchJumpProps = {
  flat: ProceedingsFlatRow[];
  onJump: (rowKey: string) => void;
  onJumpLatest: () => void;
  onJumpSelected: () => void;
  hasSelection: boolean;
  ref?: Ref<StreamSearchJumpHandle> | undefined;
};

/** Searchable text for one flat row: events, delegates, tools, moments. */
function rowText(row: ProceedingsFlatRow): string {
  switch (row.kind) {
    case 'step-header':
      return `Step ${row.step}`;
    case 'procedure':
      return `${row.event.content ?? ''} ${row.label}`;
    case 'result':
      return '';
    case 'public-card':
      return `${row.card.label} ${row.card.event.content ?? ''} ${row.card.event.type}`;
    case 'bundle':
      return `${row.bundle.country} ${row.bundle.presentLabel} ${row.bundle.pastLabel} ${row.bundle.summaryFacts.join(' ')}`;
    case 'tool':
      return `${row.row.toolName} ${row.row.summary ?? ''}`;
    case 'reasoning':
      return `${row.row.content} ${row.row.model ?? ''}`;
    case 'ambient':
      return `${row.row.country} ${row.row.label} ${row.row.pastLabel}`;
    default:
      return '';
  }
}

type Match = { row: ProceedingsFlatRow; key: string; score: number };

/**
 * Compact search/jump control beside the entry count (spec §28):
 * text search across visible stream summaries, jump to step, jump to an
 * event id, jump to latest, and jump to the selected activity.
 */
export function StreamSearchJump({ flat, onJump, onJumpLatest, onJumpSelected, hasSelection, ref }: StreamSearchJumpProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);

  const openAndFocus = () => {
    setOpen(true);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };
  useImperativeHandle(ref, () => ({ focusInput: openAndFocus }), []);

  const matches = useMemo<Match[]>(() => {
    const text = query.trim().toLowerCase();
    if (text === '') return [];
    const results: Match[] = [];
    for (const row of flat) {
      const haystack = rowText(row).toLowerCase();
      if (haystack === '') continue;
      const index = haystack.indexOf(text);
      if (index < 0) continue;
      const score = index === 0 ? 0 : 1;
      results.push({ row, key: row.key, score });
      if (results.length >= 12) break;
    }
    return results.sort((a, b) => a.score - b.score);
  }, [flat, query]);

  const stepJump = /^#?(\d{1,3})$/.exec(query.trim());
  const eventIdJump = /^evt_/.test(query.trim()) || /_step_\d{6}/.test(query.trim())
    ? flat.find((row): row is Extract<ProceedingsFlatRow, { kind: 'public-card' }> => row.kind === 'public-card' && row.card.event.id.includes(query.trim()))
    : undefined;

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        setQuery('');
      }
    };
    const onDown = (event: MouseEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);

  const jumpTo = (rowKey: string) => {
    onJump(rowKey);
    setOpen(false);
    setQuery('');
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setCursor((value) => Math.min(value + 1, matches.length + (stepJump ? 1 : 0) - 1));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setCursor((value) => Math.max(value - 1, 0));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const items = matches;
      if (cursor === 0 && stepJump) {
        jumpTo(`step-${Number(stepJump[1])}`);
        return;
      }
      const match = items[cursor];
      if (match) jumpTo(match.key);
      return;
    }
    if (event.key === 'Escape') {
      setOpen(false);
      setQuery('');
    }
  };

  const resultCount = matches.length + (stepJump ? 1 : 0) + (eventIdJump ? 1 : 0);

  return (
    <div className="stream-search" ref={anchorRef}>
      <button
        type="button"
        className="btn btn--ghost btn--sm stream-search__trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? setOpen(false) : openAndFocus())}
      >
        <Search size={14} />Search or jump…<kbd>⌘F</kbd>
      </button>
      {open ? (
        <div className="stream-search__panel" role="dialog" aria-label="Search or jump">
          <div className="stream-search__input">
            <Search size={14} />
            <input
              ref={inputRef}
              value={query}
              onChange={(event) => { setQuery(event.target.value); setCursor(0); }}
              onKeyDown={handleKeyDown}
              placeholder="Search events, delegates, tools… or paste an event id"
              aria-label="Search stream"
            />
            <button type="button" className="btn btn--icon" aria-label="Close search" onClick={() => { setOpen(false); setQuery(''); }}><X size={14} /></button>
          </div>
          <div className="stream-search__results">
            {query.trim() === '' ? (
              <div className="stream-search__actions">
                <button type="button" className="stream-search__action" onClick={() => { onJumpLatest(); setOpen(false); }}>
                  <CornerDownLeft size={13} />Jump to latest
                </button>
                {hasSelection ? (
                  <button type="button" className="stream-search__action" onClick={() => { onJumpSelected(); setOpen(false); }}>
                    <CornerDownLeft size={13} />Jump to selected activity
                  </button>
                ) : null}
                <p className="stream-search__hint">Type to search, paste an event id, or enter a step number.</p>
              </div>
            ) : resultCount === 0 ? (
              <p className="stream-search__empty">No matches in the visible stream.</p>
            ) : (
              <ul className="stream-search__list">
                {stepJump ? (
                  <li key="step-jump">
                    <button
                      type="button"
                      className={`stream-search__item${cursor === 0 ? ' is-current' : ''}`}
                      onMouseEnter={() => setCursor(0)}
                      onClick={() => jumpTo(`step-${Number(stepJump[1])}`)}
                    >
                      <span className="stream-search__item-main">Jump to step {Number(stepJump[1])}</span>
                      <span className="stream-search__item-meta">step header</span>
                    </button>
                  </li>
                ) : null}
                {eventIdJump ? (
                  <li key="event-jump">
                    <button
                      type="button"
                      className={`stream-search__item${cursor === (stepJump ? 1 : 0) ? ' is-current' : ''}`}
                      onMouseEnter={() => setCursor(stepJump ? 1 : 0)}
                      onClick={() => jumpTo(eventIdJump.key)}
                    >
                      <span className="stream-search__item-main">Jump to event</span>
                      <span className="stream-search__item-meta mono">{eventIdJump.card.event.id}</span>
                    </button>
                  </li>
                ) : null}
                {matches.map((match, index) => {
                  const offset = (stepJump ? 1 : 0) + (eventIdJump ? 1 : 0);
                  const current = cursor === index + offset;
                  return (
                    <li key={match.key}>
                      <button
                        type="button"
                        className={`stream-search__item${current ? ' is-current' : ''}`}
                        onMouseEnter={() => setCursor(index + offset)}
                        onClick={() => jumpTo(match.key)}
                      >
                        <span className="stream-search__item-main">{searchTitle(match.row)}</span>
                        <span className="stream-search__item-meta mono">step {match.row.step}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function searchTitle(row: ProceedingsFlatRow): string {
  switch (row.kind) {
    case 'ambient':
      return `${row.row.country} — ${row.row.label}`;
    case 'tool':
      return 'Agent action';
    case 'reasoning':
      return 'Reasoning record';
    case 'public-card':
      return `${row.card.label}`;
    case 'bundle':
      return `${row.bundle.country} — ${row.bundle.pastLabel}`;
    case 'step-header':
      return `Step ${row.step}`;
    case 'result':
    default:
      return '';
  }
}

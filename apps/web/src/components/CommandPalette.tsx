import { ChevronRight, Database, Eye, EyeOff, Pause, Play, Radio, Search, Settings2 } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { CloseButton } from './primitives.js';
import type { Page, Run } from '../types.js';

export type CommandPaletteProps = {
  open: boolean;
  query: string;
  run?: Run | undefined;
  live: boolean;
  onQuery: (value: string) => void;
  onClose: () => void;
  onCommand: (type: string) => void;
  onNavigate: (page: Page) => void;
  onReturnLive: () => void;
  onMode: (omniscient: boolean) => void;
};

type PaletteAction = {
  label: string;
  hint: string;
  icon: LucideIcon;
  enabled: boolean;
  run: () => void;
};

export function CommandPalette({ open, query, run, live, onQuery, onClose, onCommand, onNavigate, onReturnLive, onMode }: CommandPaletteProps) {
  const actions: PaletteAction[] = [
    { label: 'Advance one event', hint: 'Space', icon: ChevronRight, enabled: Boolean(run && live), run: () => onCommand('advance_one_step') },
    { label: 'Run to next pause', hint: 'Shift Enter', icon: Play, enabled: Boolean(run && live), run: () => onCommand('run_to_pause') },
    { label: 'Request pause', hint: 'P', icon: Pause, enabled: Boolean(run && live), run: () => onCommand('pause') },
    { label: 'Return to live edge', hint: '', icon: Radio, enabled: Boolean(run && !live), run: onReturnLive },
    { label: 'Open run registry', hint: '', icon: Database, enabled: true, run: () => onNavigate('runs') },
    { label: 'Open settings', hint: '', icon: Settings2, enabled: true, run: () => onNavigate('settings') },
    { label: 'Use Public View', hint: '', icon: EyeOff, enabled: true, run: () => onMode(false) },
    { label: 'Use Omniscient Debug', hint: '', icon: Eye, enabled: true, run: () => onMode(true) },
  ];
  if (!open) return null;
  const filtered = actions.filter((action) => action.label.toLowerCase().includes(query.toLowerCase()));
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="command-palette" role="dialog" aria-modal="true" aria-labelledby="command-title">
        <div className="palette-input">
          <Search size={17} />
          <label className="sr-only" htmlFor="command-query">Search commands</label>
          <input id="command-query" autoFocus value={query} onChange={(event) => onQuery(event.target.value)} placeholder="Search commands and views" />
          <CloseButton onClick={onClose} />
        </div>
        <div className="palette-list">
          <span id="command-title" className="kicker">Available actions</span>
          {filtered.length ? filtered.map((action) => (
            <button type="button" key={action.label} className="palette-item" disabled={!action.enabled} onClick={() => { action.run(); onClose(); }}>
              <action.icon size={16} />
              <span>{action.label}</span>
              {action.hint ? <kbd>{action.hint}</kbd> : null}
            </button>
          )) : <p>No command matches “{query}”.</p>}
        </div>
      </section>
    </div>
  );
}

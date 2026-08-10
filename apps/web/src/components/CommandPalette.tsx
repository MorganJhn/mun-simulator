import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ChevronRight, Database, FileSearch, Gauge, LayoutDashboard, Library,
  PauseCircle, Play, RotateCcw, Search, Settings2, Square, Zap,
} from 'lucide-react';
import { Dialog } from './primitives.js';
import type { ControlAction, DiagTab, Page, Run } from '../types.js';

export type CommandPaletteProps = {
  open: boolean;
  query: string;
  onQuery: (value: string) => void;
  onClose: () => void;
  run?: Run | undefined;
  pending?: string | undefined;
  // §Phase E: continue_deferred is an INTERNAL transition (server-side
  // submission path only) — never part of the web control surface.
  onCommand: (type: Exclude<ControlAction, 'continue_deferred'> | 'run_to_pause' | 'export') => void;
  onNavigate: (page: Page) => void;
  onDiagTab: (tab: DiagTab) => void;
};

type PaletteGroup = 'Navigation' | 'Run controls' | 'Visibility' | 'Utilities';

const GROUP_ORDER: PaletteGroup[] = ['Navigation', 'Run controls', 'Visibility', 'Utilities'];

type PaletteCommand = {
  label: string;
  keywords: string;
  hint?: string | undefined;
  icon: ReactNode;
  group: PaletteGroup;
  enabled: boolean;
  note?: string | undefined;
  run: () => void;
};

/** 620 px command palette (implementation spec §4.1 note). */
export function CommandPalette({
  open, query, onQuery, onClose, run, pending,
  onCommand, onNavigate, onDiagTab,
}: CommandPaletteProps) {
  const [selected, setSelected] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const hasRun = Boolean(run);
  const editing = (type: Exclude<ControlAction, 'continue_deferred'> | 'run_to_pause') => () => onCommand(type);

  const commands = useMemo<PaletteCommand[]>(() => {
    const runState = run?.status;
    const runnable = Boolean(hasRun && (runState === 'paused' || runState === 'running') && pending === undefined);
    const result: PaletteCommand[] = [
      {
        label: 'Open run registry', keywords: 'runs registry create list', icon: <Database size={16} />, group: 'Navigation', enabled: true,
        run: () => onNavigate('runs'),
      },
      {
        label: 'Open scenario studio', keywords: 'scenario editor committee roster rules prompts tools', icon: <Library size={16} />, group: 'Navigation', enabled: true,
        run: () => onNavigate('scenarios'),
      },
      {
        label: 'Open conference', keywords: 'conference committee stream floor workspace', icon: <LayoutDashboard size={16} />, group: 'Navigation', enabled: true,
        run: () => onNavigate('conference'),
      },
      {
        label: 'Open preparation', keywords: 'preparation research memory position paper delegates', icon: <LayoutDashboard size={16} />, group: 'Navigation', enabled: hasRun,
        run: () => onNavigate('preparation'),
      },
      {
        label: 'Open diagnostics', keywords: 'diagnostics state context calls integrity telemetry', icon: <FileSearch size={16} />, group: 'Navigation', enabled: true,
        run: () => onNavigate('diagnostics'),
      },
      ...(['state', 'context', 'calls', 'integrity'] as DiagTab[]).map((tab) => {
        const labels: Record<DiagTab, string> = { state: 'Diagnostics · State', context: 'Diagnostics · Context', calls: 'Diagnostics · Calls', integrity: 'Diagnostics · Integrity' };
        const icons: Record<DiagTab, ReactNode> = { state: <Gauge size={16} />, context: <Database size={16} />, calls: <FileSearch size={16} />, integrity: <ChevronRight size={16} /> };
        return {
          label: labels[tab],
          keywords: `diagnostics ${tab}`,
          icon: icons[tab],
          group: 'Navigation' as const,
          enabled: true,
          run: () => { onNavigate('diagnostics'); onDiagTab(tab); },
        };
      }),
      {
        label: 'Open settings', keywords: 'settings defaults provider', icon: <Settings2 size={16} />, group: 'Navigation', enabled: true,
        run: () => onNavigate('settings'),
      },
      {
        label: 'Run next step', keywords: 'advance step commit space', hint: 'Space', icon: <Play size={16} />, group: 'Run controls',
        enabled: runnable, note: runnable ? undefined : 'Available on a paused or running run.',
        run: editing('play_next'),
      },
      {
        label: 'Pause after current step', keywords: 'pause after step', hint: 'Shift+Enter', icon: <PauseCircle size={16} />, group: 'Run controls',
        enabled: runnable, note: runnable ? undefined : 'Available on a paused or running run.',
        run: editing('pause_after_step'),
      },
      {
        label: 'Stop now', keywords: 'stop immediate pause', hint: 'P', icon: <Square size={15} />, group: 'Run controls',
        enabled: Boolean(hasRun && runState === 'running' && pending === undefined),
        note: runState === 'running' && pending === undefined ? undefined : 'Stop applies while the run is executing.',
        run: editing('stop_now'),
      },
      {
        label: 'Auto-run', keywords: 'auto run continuous', icon: <Zap size={16} />, group: 'Run controls',
        enabled: runnable, note: runnable ? undefined : 'Available on a paused or running run.',
        run: editing('start_auto'),
      },
      {
        label: 'Run to next natural boundary', keywords: 'run to pause boundary legacy', icon: <PauseCircle size={14} />, group: 'Run controls',
        enabled: runnable, note: runnable ? undefined : 'Available on a paused or running run.',
        run: editing('run_to_pause'),
      },
      {
        label: 'Export run', keywords: 'export trace diagnostics', icon: <RotateCcw size={16} />, group: 'Utilities',
        enabled: hasRun, run: () => onCommand('export'),
      },
    ];
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, pending, hasRun]);

  useEffect(() => {
    setSelected(0);
    if (open) listRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [open, query]);

  if (!open) return null;

  const q = query.trim().toLowerCase();
  const filtered = commands.filter((command) => {
    if (q === '') return true;
    return `${command.label} ${command.keywords}`.toLowerCase().includes(q);
  });

  const grouped: Array<{ name: PaletteCommand['group']; items: PaletteCommand[] }> = GROUP_ORDER
    .map((name) => ({ name, items: filtered.filter((command) => command.group === name) }))
    .filter((group) => group.items.length > 0);

  const within = (delta: number) => {
    const enabled = filtered.filter((command) => command.enabled);
    if (enabled.length === 0) return;
    const currentIndex = enabled.indexOf(filtered[selected] ?? enabled[0]!);
    const next = (currentIndex + delta + enabled.length) % enabled.length;
    const target = enabled[next]!;
    setSelected(filtered.indexOf(target));
    const list = listRef.current;
    const node = list?.querySelector<HTMLButtonElement>(`[data-palette-index="${filtered.indexOf(target)}"]`);
    node?.focus();
    node?.scrollIntoView({ block: 'nearest' });
  };

  const jumpToEdge = (edge: 'first' | 'last') => {
    const enabled = filtered.filter((command) => command.enabled);
    if (enabled.length === 0) return;
    const target = enabled[edge === 'first' ? 0 : enabled.length - 1]!;
    setSelected(filtered.indexOf(target));
    const list = listRef.current;
    const node = list?.querySelector<HTMLButtonElement>(`[data-palette-index="${filtered.indexOf(target)}"]`);
    node?.focus();
    node?.scrollIntoView({ block: 'nearest' });
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); within(1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); within(-1); }
    else if (event.key === 'Home') { event.preventDefault(); jumpToEdge('first'); }
    else if (event.key === 'End') { event.preventDefault(); jumpToEdge('last'); }
    else if (event.key === 'Enter') {
      const target = filtered[selected];
      if (target && target.enabled) { event.preventDefault(); target.run(); onQuery(''); onClose(); }
    }
  };

  return (
    <Dialog open={open} onClose={() => { onQuery(''); onClose(); }} label="Command palette" width={620} className="dialog--palette">
      <div className="command-palette" onKeyDown={onKeyDown}>
        <div className="palette-input">
          <Search size={17} />
          <label className="sr-only" htmlFor="command-query">Search commands</label>
          <input
            id="command-query"
            autoFocus
            value={query}
            onChange={(event) => { onQuery(event.target.value); setSelected(0); }}
            placeholder="Search commands and views"
          />
          <span className="palette-hint">Esc</span>
        </div>
        <div className="palette-list" ref={listRef}>
          {grouped.length === 0 ? (
            <p className="palette-empty">No command matches “{query}”.</p>
          ) : (
            grouped.map((group) => (
              <div key={group.name}>
                <div className="palette-group">{group.name}</div>
                {group.items.map((command) => {
                  const index = filtered.indexOf(command);
                  const isSelected = index === selected;
                  return (
                    <button
                      type="button"
                      key={command.label}
                      data-palette-index={index}
                      className={`palette-item${isSelected ? ' is-selected' : ''}`}
                      disabled={!command.enabled}
                      title={command.enabled ? undefined : command.note}
                      onMouseEnter={() => setSelected(index)}
                      onClick={() => { if (command.enabled) { command.run(); onQuery(''); onClose(); } }}
                    >
                      {command.icon}
                      <span>{command.label}</span>
                      {command.hint ? <kbd>{command.hint}</kbd> : null}
                      {command.note ? <span className="palette-note">{command.note}</span> : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
}

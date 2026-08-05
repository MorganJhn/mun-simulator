import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown, ChevronLeft, ChevronRight, Database, Eye, EyeOff, FileSearch,
  Gauge, LayoutDashboard, MessageSquareText, Pause, Play, Radio, RotateCcw,
  Search, Settings2, Users,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Dialog } from './primitives.js';
import type { DiagTab, Page, Run, WorkspaceDest } from '../types.js';

export type CommandPaletteProps = {
  open: boolean;
  query: string;
  onQuery: (value: string) => void;
  onClose: () => void;
  run?: Run | undefined;
  live: boolean;
  onCommand: (type: string) => void;
  onNavigate: (page: Page) => void;
  onReturnLive: () => void;
  onBack: () => void;
  onMode: (omniscient: boolean) => void;
  onDest: (dest: WorkspaceDest) => void;
  onDiagTab: (tab: DiagTab) => void;
};

type PaletteGroup = 'Navigation' | 'Run controls' | 'History' | 'Visibility' | 'Utilities';

const GROUP_ORDER: PaletteGroup[] = ['Navigation', 'Run controls', 'History', 'Visibility', 'Utilities'];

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

/** 620 px command palette (directive §14). */
export function CommandPalette({
  open, query, onQuery, onClose, run, live,
  onCommand, onNavigate, onReturnLive, onBack, onMode, onDest, onDiagTab,
}: CommandPaletteProps) {
  const [selected, setSelected] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const hasRun = Boolean(run);
  const editing = (type: string) => () => onCommand(type);

  const commands = useMemo<PaletteCommand[]>(() => {
    const runState = run?.status;
    const liveReady = Boolean(hasRun && live && (runState === 'paused' || runState === 'running' || runState === 'pausing'));
    const result: PaletteCommand[] = [
      {
        label: 'Open run registry', keywords: 'runs registry create list', icon: <Database size={16} />, group: 'Navigation', enabled: true,
        run: () => onNavigate('runs'),
      },
      {
        label: 'Open settings', keywords: 'settings defaults provider', icon: <Settings2 size={16} />, group: 'Navigation', enabled: true,
        run: () => onNavigate('settings'),
      },
      {
        label: 'Open committee', keywords: 'committee stage floor', icon: <LayoutDashboard size={16} />, group: 'Navigation', enabled: true,
        run: () => onDest('committee'),
      },
      {
        label: 'Open delegates', keywords: 'delegates roster memory', icon: <Users size={16} />, group: 'Navigation', enabled: true,
        run: () => onDest('delegates'),
      },
      {
        label: 'Open transcript', keywords: 'transcript public record', icon: <MessageSquareText size={16} />, group: 'Navigation', enabled: true,
        run: () => onDest('transcript'),
      },
      {
        label: 'Open diagnostics', keywords: 'diagnostics state context calls integrity telemetry', icon: <FileSearch size={16} />, group: 'Navigation', enabled: true,
        run: () => onDest('diagnostics'),
      },
      ...(['state', 'context', 'calls', 'integrity'] as DiagTab[]).map((tab, index) => {
        const labels: Record<DiagTab, string> = { state: 'Diagnostics · State', context: 'Diagnostics · Context', calls: 'Diagnostics · Calls', integrity: 'Diagnostics · Integrity' };
        const icons: Record<DiagTab, ReactNode> = { state: <Gauge size={16} />, context: <Database size={16} />, calls: <FileSearch size={16} />, integrity: <ChevronRight size={16} /> };
        return {
          label: labels[tab],
          keywords: `diagnostics ${tab} ${index}`,
          icon: icons[tab],
          group: 'Navigation' as const,
          enabled: true,
          run: () => { onDest('diagnostics'); onDiagTab(tab); },
        };
      }),
      {
        label: 'Advance event', keywords: 'advance step commit space', hint: 'Space', icon: <Play size={16} />, group: 'Run controls',
        enabled: liveReady, note: liveReady ? undefined : 'Available while live on a paused or running run.',
        run: editing('advance_one_step'),
      },
      {
        label: 'Run to pause', keywords: 'run to pause continue next pause boundary', hint: 'Shift+Enter', icon: <ChevronDown size={16} />, group: 'Run controls',
        enabled: liveReady, note: liveReady ? undefined : 'Available while live on a paused or running run.',
        run: editing('run_to_pause'),
      },
      {
        label: 'Request pause', keywords: 'pause cooperative', hint: 'P', icon: <Pause size={16} />, group: 'Run controls',
        enabled: Boolean(hasRun && live && (runState === 'running' || runState === 'pausing')),
        note: (runState === 'running' || runState === 'pausing') && live ? undefined : 'Pause applies while the run is executing.',
        run: editing('pause'),
      },
      {
        label: 'Return live', keywords: 'return live latest edge', icon: <Radio size={16} />, group: 'History',
        enabled: Boolean(hasRun && !live), note: live ? 'Already at the live edge.' : undefined,
        run: onReturnLive,
      },
      {
        label: 'Back one step', keywords: 'back earlier history', icon: <ChevronLeft size={16} />, group: 'History',
        enabled: Boolean(hasRun && (run?.stepSeq ?? 0) > 1),
        run: onBack,
      },
      {
        label: 'Use Public View', keywords: 'public view visibility private', icon: <EyeOff size={16} />, group: 'Visibility', enabled: true,
        run: () => onMode(false),
      },
      {
        label: 'Use Omniscient Debug', keywords: 'omniscient debug visibility telemetry private', icon: <Eye size={16} />, group: 'Visibility', enabled: true,
        run: () => onMode(true),
      },
      {
        label: 'Export run', keywords: 'export trace diagnostics', icon: <RotateCcw size={16} />, group: 'Utilities',
        enabled: hasRun, run: () => onCommand('export'),
      },
    ];
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, live, hasRun]);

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

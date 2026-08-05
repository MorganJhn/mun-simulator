import { Activity, Command, Download, EllipsisVertical, FileCog, Settings2, ShieldCheck } from 'lucide-react';
import { Badge, Menu, SegmentedControl, StatusIndicator, Tip } from './primitives.js';
import { toRunSummary } from '../present.js';
import type { Page, Run, ScenarioSummary } from '../types.js';

export type AppHeaderProps = {
  page: Page;
  onNavigate: (page: Page) => void;
  run?: Run | undefined;
  scenario?: ScenarioSummary | undefined;
  rosterSize?: number | undefined;
  omniscient: boolean;
  onToggleMode: () => void;
  onPalette: () => void;
  onMore: (action: 'export' | 'integrity' | 'config' | 'settings') => void;
};

/** 56 px application header (directive §5.1). */
export function AppHeader({ page, onNavigate, run, scenario, rosterSize, omniscient, onToggleMode, onPalette, onMore }: AppHeaderProps) {
  const summary = toRunSummary(run, scenario?.name, rosterSize);
  return (
    <header className="app-header">
      <a className="skip-link" href="#main-content">Skip to main content</a>

      <button type="button" className="app-header__brand" onClick={() => onNavigate('runs')} title="MUN Agent Harness">
        <span className="brand-mark"><Activity size={16} /></span>
        <span>
          <span className="brand-name">MUN</span>
          <span className="brand-sub">Agent Harness</span>
        </span>
      </button>

      <nav className="app-header__nav" aria-label="Primary">
        <button type="button" className={`nav-link${page === 'runs' ? ' is-active' : ''}`} onClick={() => onNavigate('runs')}>Runs</button>
        <button type="button" className={`nav-link${page === 'workspace' ? ' is-active' : ''}`} onClick={() => onNavigate('workspace')}>Workspace</button>
      </nav>

      <div className="app-header__identity">
        {scenario ? (
          <Tip label={`${scenario.committee} — ${scenario.agenda}`}>
            <span className="identity-stack">
              <span className="identity-line">{scenario.committee}</span>
              <span className="identity-sub">{scenario.agenda}</span>
            </span>
          </Tip>
        ) : null}
      </div>

      <div className="app-header__utilities">
        {run ? (
          <StatusIndicator
            tone={summary?.statusTone ?? 'neutral'}
            label={summary?.statusLabel}
            detail={run ? <span className="status-cluster__provider"><Badge kind={run.mode === 'provider' ? 'provider' : 'mock'}>{run.mode === 'provider' ? 'Provider' : 'Mock'}</Badge></span> : undefined}
          />
        ) : null}

        <SegmentedControl
          ariaLabel="Observer mode"
          value={omniscient ? 'debug' : 'public'}
          onChange={(value) => {
            if ((value === 'debug') !== omniscient) onToggleMode();
          }}
          options={[
            { value: 'public', label: 'Public View' },
            { value: 'debug', label: 'Omniscient Debug' },
          ]}
        />

        <Tip label="Command palette (Ctrl+K)">
          <button type="button" className="btn btn--icon" aria-label="Open command palette" onClick={onPalette}>
            <Command size={16} />
          </button>
        </Tip>

        <Menu
          label="More"
          icon={<EllipsisVertical size={16} />}
          items={[
            { label: 'Export run', icon: <Download size={16} />, disabled: !run, onClick: () => onMore('export') },
            { label: 'Integrity details', icon: <ShieldCheck size={16} />, disabled: !run, onClick: () => onMore('integrity') },
            { label: 'Run configuration', icon: <FileCog size={16} />, disabled: !run, onClick: () => onMore('config') },
            { label: 'Settings', icon: <Settings2 size={16} />, onClick: () => onMore('settings') },
          ]}
        />
      </div>
    </header>
  );
}

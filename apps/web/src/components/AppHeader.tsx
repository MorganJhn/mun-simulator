import { Activity, Download, EllipsisVertical, Eye, EyeOff, FileCog, PanelRight, Settings2, ShieldCheck } from 'lucide-react';
import { Badge, Menu, StatusDot, Tip } from './primitives.js';
import { title } from '../lib.js';
import type { Page, Run, ScenarioSummary } from '../types.js';

export type AppHeaderProps = {
  page: Page;
  onNavigate: (page: Page) => void;
  run?: Run | undefined;
  scenario?: ScenarioSummary | undefined;
  omniscient: boolean;
  onToggleMode: () => void;
  onInspect: () => void;
  onMore: (action: 'export' | 'integrity' | 'config' | 'settings') => void;
};

/** 56 px application header: brand, routes, run identity, global status, mode, utilities. */
export function AppHeader({ page, onNavigate, run, scenario, omniscient, onToggleMode, onInspect, onMore }: AppHeaderProps) {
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
            <span className="identity-line">{scenario.committee}</span>
            <span className="identity-sub">{scenario.agenda}</span>
          </Tip>
        ) : null}
      </div>

      <div className="app-header__utilities">
        <span className="status-cluster">
          <StatusDot status={run?.status} />
          <span>{title(run?.status)}</span>
          {run ? (
            <span className="status-cluster__provider">
              <Badge kind={run.mode === 'provider' ? 'provider' : 'mock'}>{run.mode === 'provider' ? 'Provider' : 'Mock'}</Badge>
            </span>
          ) : null}
          {run ? <span className="mono">Step {run.stepSeq}</span> : null}
        </span>

        <div className="seg" role="group" aria-label="Observer mode">
          <button type="button" className={`seg__btn${!omniscient ? ' is-active' : ''}`} aria-pressed={!omniscient} onClick={onToggleMode}>
            <EyeOff size={16} />Public View
          </button>
          <button type="button" className={`seg__btn seg__btn--debug${omniscient ? ' is-active' : ''}`} aria-pressed={omniscient} onClick={onToggleMode}>
            <Eye size={16} />Omniscient Debug
          </button>
        </div>

        <button type="button" className="btn btn--icon" aria-label="Inspect" title="Inspect" onClick={onInspect}>
          <PanelRight size={16} />
        </button>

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

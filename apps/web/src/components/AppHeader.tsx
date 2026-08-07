import { Activity, Command, Download, EllipsisVertical, FileCog, Settings2, ShieldCheck, Wrench } from 'lucide-react';
import { Badge, Menu, SegmentedControl, Tip } from './primitives.js';
import type { Page, Run, ScenarioSummary } from '../types.js';
import type { ApiView } from '../api/client.js';

export type AppHeaderProps = {
  page: Page;
  onNavigate: (page: Page) => void;
  run?: Run | undefined;
  scenario?: ScenarioSummary | undefined;
  view: ApiView;
  onViewChange: (view: ApiView) => void;
  onPalette: () => void;
  onMore: (action: 'export' | 'integrity' | 'config' | 'settings' | 'diagnostics') => void;
};

/** Status text per the implementation spec §4.3: LIVE RUN / PAUSED / COMPLETED / FAILED. */
function statusText(run: Run | undefined): string {
  if (!run) return 'NO RUN';
  switch (run.status) {
    case 'running':
      return 'LIVE RUN';
    case 'paused':
      return 'PAUSED';
    case 'completed':
      return 'COMPLETED';
    case 'failed':
      return 'FAILED';
    default:
      return run.status.toUpperCase();
  }
}

/** 76 px application header (§4); 68 px on narrow desktop. Runs | Workspace
 * nav only. The Public/Operator view control lives here (ui-revamp §7.1). */
export function AppHeader({ page, onNavigate, run, scenario, view, onViewChange, onPalette, onMore }: AppHeaderProps) {
  const modeLabel = run?.mode === 'provider' ? 'Provider' : 'Mock';

  return (
    <header className="app-header app-header--workspace">
      <a className="skip-link" href="#main-content">Skip to main content</a>

      <div className="app-header__brand">
        <button type="button" className="app-header__brand-mark" onClick={() => onNavigate('runs')} title="MUN Agent Harness">
          <span className="brand-mark"><Activity size={16} /></span>
          <span className="app-header__brand-stack">
            <span className="brand-name">MUN</span>
            <span className="brand-sub">AGENT HARNESS</span>
          </span>
        </button>
        <nav className="app-header__nav" aria-label="Primary">
          <button type="button" className={`nav-link${page === 'runs' ? ' is-active' : ''}`} onClick={() => onNavigate('runs')}>Runs</button>
          <button type="button" className={`nav-link${page === 'workspace' ? ' is-active' : ''}`} onClick={() => onNavigate('workspace')}>Workspace</button>
        </nav>
      </div>

      <div className="app-header__identity">
        {scenario ? (
          <Tip label={`${scenario.committee} — ${scenario.agenda}`}>
            <span className="identity-stack">
              <span className="identity-line">{scenario.committee}</span>
              <span className="identity-sub">{scenario.agenda}</span>
            </span>
          </Tip>
        ) : (
          <span className="identity-stack">
            <span className="identity-line">MUN Agent Harness</span>
            <span className="identity-sub">Committee workspace</span>
          </span>
        )}
      </div>

      <div className="app-header__view">
        <SegmentedControl
          ariaLabel="View mode"
          options={[
            { value: 'operator', label: 'Operator' },
            { value: 'public', label: 'Public' },
          ]}
          value={view}
          onChange={(next) => onViewChange(next)}
        />
      </div>

      <div className="app-header__utilities">
        <span className={`header-status header-status--${run?.status ?? 'none'}`}>{statusText(run)}</span>
        {run ? <Badge kind={run.mode === 'provider' ? 'provider' : 'mock'}>{modeLabel}</Badge> : null}
        <Tip label="Command palette (Ctrl+K)">
          <button type="button" className="btn btn--icon" aria-label="Open command palette" onClick={onPalette}>
            <Command size={16} />
          </button>
        </Tip>
        <Menu
          label="More"
          icon={<EllipsisVertical size={16} />}
          items={[
            { label: 'Diagnostics', icon: <Wrench size={16} />, disabled: !run, onClick: () => onMore('diagnostics') },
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

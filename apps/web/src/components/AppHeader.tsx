import { BankIcon } from '@phosphor-icons/react/dist/csr/Bank';
import { BookOpenTextIcon } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { BooksIcon } from '@phosphor-icons/react/dist/csr/Books';
import { CommandIcon } from '@phosphor-icons/react/dist/csr/Command';
import { CpuIcon } from '@phosphor-icons/react/dist/csr/Cpu';
import { DatabaseIcon } from '@phosphor-icons/react/dist/csr/Database';
import { DotsThreeVerticalIcon } from '@phosphor-icons/react/dist/csr/DotsThreeVertical';
import { DownloadSimpleIcon } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { FileTextIcon } from '@phosphor-icons/react/dist/csr/FileText';
import { ShieldCheckIcon } from '@phosphor-icons/react/dist/csr/ShieldCheck';
import { SlidersHorizontalIcon } from '@phosphor-icons/react/dist/csr/SlidersHorizontal';
import { WrenchIcon } from '@phosphor-icons/react/dist/csr/Wrench';
import { Badge, Menu, Tip } from './primitives.js';
import type { Page, Run, ScenarioSummary } from '../types.js';
export type AppHeaderProps = {
  page: Page;
  onNavigate: (page: Page) => void;
  run?: Run | undefined;
  scenario?: ScenarioSummary | undefined;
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

/** Global operator navigation. Run identity stays in the context bar. */
export function AppHeader({ page, onNavigate, run, scenario, onPalette, onMore }: AppHeaderProps) {
  const modeLabel = run?.mode === 'provider' ? 'Provider' : 'Mock';
  const conferenceAvailable = run?.phase !== undefined && run.phase !== 'preparation' && run.phase !== 'preparation_review' && run.phase !== 'conference_reset';
  const libraryPage = page === 'runs' || page === 'scenarios';

  const railItems = [
    { id: 'runs' as const, label: 'Runs', icon: DatabaseIcon, disabled: false },
    { id: 'scenarios' as const, label: 'Scenarios', icon: BooksIcon, disabled: false },
    { id: 'preparation' as const, label: 'Preparation', icon: BookOpenTextIcon, disabled: !run },
    { id: 'conference' as const, label: 'Conference', icon: BankIcon, disabled: !conferenceAvailable },
  ];

  return (
    <>
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <aside className="app-rail" aria-label="Primary navigation">
        <button type="button" className="app-rail__brand" onClick={() => onNavigate('runs')} aria-label="MUN Operations home">
          <span className="brand-mark"><BankIcon size={18} weight="fill" /></span>
          <span className="brand-name">MUN</span>
        </button>
        <nav className="app-rail__nav" aria-label="Application">
          <span className="app-rail__label">Work</span>
          {railItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={`app-rail__link${page === item.id ? ' is-active' : ''}`}
                aria-current={page === item.id ? 'page' : undefined}
                disabled={item.disabled}
                onClick={() => onNavigate(item.id)}
              >
                <Icon size={19} weight={page === item.id ? 'duotone' : 'regular'} />
                <span>{item.label}</span>
              </button>
            );
          })}
          <span className="app-rail__rule" />
          <span className="app-rail__label">System</span>
          <button type="button" className={`app-rail__link${page === 'runtime' ? ' is-active' : ''}`} onClick={() => onNavigate('runtime')}>
            <CpuIcon size={19} weight={page === 'runtime' ? 'duotone' : 'regular'} /><span>Runtime</span>
          </button>
          <button type="button" className={`app-rail__link${page === 'diagnostics' ? ' is-active' : ''}`} disabled={!run} onClick={() => onNavigate('diagnostics')}>
            <WrenchIcon size={19} /><span>Diagnostics</span>
          </button>
          <button type="button" className={`app-rail__link${page === 'settings' ? ' is-active' : ''}`} onClick={() => onNavigate('settings')}>
            <SlidersHorizontalIcon size={19} /><span>Settings</span>
          </button>
        </nav>
        <div className="app-rail__foot" aria-hidden="true"><span>OP</span><i /></div>
      </aside>

      <header className="app-header app-header--command-centre">
        <div className="app-header__identity">
        {libraryPage ? (
          <span className="identity-stack">
            <span className="identity-line">Simulation library</span>
            <span className="identity-sub">Runs and committee scenarios</span>
          </span>
        ) : scenario ? (
          <Tip label={`${scenario.committee} — ${scenario.agenda}`}>
            <span className="identity-stack">
              <span className="identity-line">{scenario.committee}</span>
              <span className="identity-sub">{scenario.agenda}</span>
            </span>
          </Tip>
        ) : (
          <span className="identity-stack">
            <span className="identity-line">Operator console</span>
            <span className="identity-sub">Select a run to begin</span>
          </span>
        )}
        </div>

        <div className="app-header__utilities">
        {!libraryPage ? <span className={`header-status header-status--${run?.status ?? 'none'}`}>{statusText(run)}</span> : null}
        {!libraryPage && run ? <Badge kind={run.mode === 'provider' ? 'provider' : 'mock'}>{modeLabel}</Badge> : null}
        <Tip label="Search and commands (Ctrl+K)">
          <button type="button" className="app-header__command" aria-label="Open command palette" onClick={onPalette}>
            <CommandIcon size={15} weight="bold" />
            <span>Command</span>
            <kbd>Ctrl K</kbd>
          </button>
        </Tip>
          <Menu
          label="More"
          icon={<DotsThreeVerticalIcon size={17} weight="bold" />}
          items={[
            { label: 'Diagnostics', icon: <WrenchIcon size={16} />, disabled: !run, onClick: () => onMore('diagnostics') },
            { label: 'Export run', icon: <DownloadSimpleIcon size={16} />, disabled: !run, onClick: () => onMore('export') },
            { label: 'Integrity details', icon: <ShieldCheckIcon size={16} />, disabled: !run, onClick: () => onMore('integrity') },
            { label: 'Run configuration', icon: <FileTextIcon size={16} />, disabled: !run, onClick: () => onMore('config') },
            { label: 'Settings', icon: <SlidersHorizontalIcon size={16} />, onClick: () => onMore('settings') },
          ]}
          />
        </div>
      </header>
    </>
  );
}

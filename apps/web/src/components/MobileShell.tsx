import { useEffect, useState, type ReactNode } from 'react';
import { BookOpenText, Command, Database, Ellipsis, Landmark } from 'lucide-react';
import { SideSheet } from './primitives.js';
import type { Page, Run } from '../types.js';

export type MobileMoreAction = 'export' | 'integrity' | 'config' | 'settings' | 'diagnostics';

export type MobileShellProps = {
  page: Page;
  onNavigate: (page: Page) => void;
  run?: Run | undefined;
  /** Status line owned by App (runStatusLabel) — the shell never derives run text. */
  statusText: string;
  onPalette: () => void;
  onMore: (action: MobileMoreAction) => void;
  children: ReactNode;
};

/** Task 2: custom mobile frame. Same pages as children, zero content duplication. */
export function MobileShell({ page, onNavigate, run, statusText, onPalette, onMore, children }: MobileShellProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const conferenceAvailable =
    run?.phase !== undefined && run.phase !== 'preparation' && run.phase !== 'preparation_review' && run.phase !== 'conference_reset';

  // SideSheet portals to document.body, so the bottom-sheet restyle in
  // mobile.css keys off this attribute instead of a wrapper class.
  useEffect(() => {
    if (!moreOpen) return;
    document.body.dataset.mobileMore = 'open';
    return () => {
      delete document.body.dataset.mobileMore;
    };
  }, [moreOpen]);

  const go = (next: Page) => {
    setMoreOpen(false);
    onNavigate(next);
  };

  return (
    <div className="mobile-shell">
      <header className="mobile-shell__top">
        <span className="mobile-shell__status">
          <span className={`mobile-shell__dot mobile-shell__dot--${run?.status ?? 'none'}`} aria-hidden="true" />
          <span>{statusText}</span>
        </span>
        <button type="button" className="mobile-shell__iconbtn" aria-label="Open command palette" onClick={onPalette}>
          <Command size={19} />
        </button>
        <button type="button" className="mobile-shell__iconbtn" aria-label="More options" onClick={() => setMoreOpen(true)}>
          <Ellipsis size={20} />
        </button>
      </header>
      <div className="mobile-shell__content">{children}</div>
      <nav className="mobile-shell__tabs" aria-label="Mobile primary">
        <button
          type="button"
          className={`mobile-shell__tab${page === 'runs' ? ' is-active' : ''}`}
          aria-current={page === 'runs' ? 'page' : undefined}
          onClick={() => onNavigate('runs')}
        >
          <Database size={20} />
          <span>Runs</span>
        </button>
        <button
          type="button"
          className={`mobile-shell__tab${page === 'preparation' ? ' is-active' : ''}`}
          aria-current={page === 'preparation' ? 'page' : undefined}
          disabled={!run}
          onClick={() => onNavigate('preparation')}
        >
          <BookOpenText size={20} />
          <span>Preparation</span>
        </button>
        <button
          type="button"
          className={`mobile-shell__tab${page === 'conference' ? ' is-active' : ''}`}
          aria-current={page === 'conference' ? 'page' : undefined}
          disabled={!conferenceAvailable}
          onClick={() => onNavigate('conference')}
        >
          <Landmark size={20} />
          <span>Conference</span>
        </button>
        <button type="button" className="mobile-shell__tab" onClick={() => setMoreOpen(true)}>
          <Ellipsis size={20} />
          <span>More</span>
        </button>
      </nav>
      <SideSheet open={moreOpen} onClose={() => setMoreOpen(false)} title="More">
        <nav className="mobile-more__list" aria-label="More pages">
          {(
            [
              { id: 'scenarios', label: 'Scenarios' },
              { id: 'runtime', label: 'Runtime' },
              { id: 'diagnostics', label: 'Diagnostics' },
              { id: 'settings', label: 'Settings' },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              className="mobile-more__item"
              aria-current={page === item.id ? 'page' : undefined}
              disabled={item.id === 'diagnostics' && !run}
              onClick={() => go(item.id)}
            >
              {item.label}
            </button>
          ))}
          {run ? (
            <>
              <span className="mobile-more__rule" aria-hidden="true" />
              <button
                type="button"
                className="mobile-more__item"
                onClick={() => {
                  setMoreOpen(false);
                  onMore('export');
                }}
              >
                Export run
              </button>
              <button
                type="button"
                className="mobile-more__item"
                onClick={() => {
                  setMoreOpen(false);
                  onMore('integrity');
                }}
              >
                Integrity details
              </button>
            </>
          ) : null}
        </nav>
      </SideSheet>
    </div>
  );
}

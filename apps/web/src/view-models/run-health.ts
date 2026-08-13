import type { IntegrityReport, Run } from '../types.js';

/** Presentation for the cheap, runtime-only health probe. It is deliberately
 * separate from the full integrity audit: a live worker necessarily has an
 * open activity while it is making a provider call. */
export type RunHealthDisplay = {
  tone: 'neutral' | 'active' | 'success' | 'warning';
  label: 'Checking' | 'Active work' | 'OK' | 'Warning';
  state: 'unavailable' | 'active' | 'passed' | 'warning';
};

export function runHealthDisplay(run: Run | undefined, report: IntegrityReport | undefined): RunHealthDisplay {
  if (!report) return { tone: 'neutral', label: 'Checking', state: 'unavailable' };
  if (run?.status === 'running' && report.checks.no_open_activities === false) {
    return { tone: 'active', label: 'Active work', state: 'active' };
  }
  if (report.ok) return { tone: 'success', label: 'OK', state: 'passed' };
  return { tone: 'warning', label: 'Warning', state: 'warning' };
}

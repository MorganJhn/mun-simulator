import { describe, expect, it } from 'vitest';
import { runHealthDisplay } from '../../apps/web/src/view-models/run-health.js';
import type { IntegrityReport, Run } from '../../apps/web/src/types.js';

function run(status: Run['status']): Run {
  return { id: 'run_health_test', status } as Run;
}

function report(ok: boolean, checks: Record<string, boolean>): IntegrityReport {
  return { ok, checks };
}

describe('runHealthDisplay', () => {
  it('does not call a running provider turn failed just because it has an open activity', () => {
    expect(runHealthDisplay(run('running'), report(false, { run_exists: true, no_open_activities: false }))).toEqual({
      tone: 'active',
      label: 'Active work',
      state: 'active',
    });
  });

  it('surfaces an actual fast-health problem as a warning, not an integrity failure', () => {
    expect(runHealthDisplay(run('paused'), report(false, { run_exists: false, no_open_activities: true }))).toEqual({
      tone: 'warning',
      label: 'Warning',
      state: 'warning',
    });
  });

  it('labels a clean fast-health check accurately', () => {
    expect(runHealthDisplay(run('paused'), report(true, { run_exists: true, no_open_activities: true }))).toEqual({
      tone: 'success',
      label: 'OK',
      state: 'passed',
    });
  });
});

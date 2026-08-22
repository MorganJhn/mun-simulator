import type { ReactNode } from 'react';
import type { Run } from '../types.js';
import { useRollCall } from '../api/roll-call-queries.js';
import { useGsl } from '../api/gsl-queries.js';
import { RollCallStrip } from './RollCallStrip.js';
import { GSLQueuePanel } from './GSLQueuePanel.js';
import { useWorkspaceDelegates } from '../api/workspace-queries.js';

export type WorkspaceShellProps = {
  run?: Run | undefined;
  children: ReactNode;
};

/**
 * Task 6 workspace shell — renders procedural phase panels.
 * When run.proceduralPhase (or run.phase fallback) is roll_call, shows
 * RollCallStrip; when gsl, shows GSLQueuePanel. Operator-gated close/approve
 * lives inside those panels via operatorToken().
 */
export function WorkspaceShell({ run, children }: WorkspaceShellProps) {
  const runId = run?.id;
  const delegatesQ = useWorkspaceDelegates(runId);
  const rollCallQ = useRollCall(runId);
  const gslQ = useGsl(runId);
  const phase: string | undefined = (() => {
    if (!run) return undefined;
    if ('proceduralPhase' in run) {
      const v = (run as unknown as Record<string, unknown>)['proceduralPhase'];
      if (typeof v === 'string') return v;
    }
    return run.phase;
  })();
  const showRollCall = phase === 'roll_call';
  const showGsl = phase === 'gsl';
  return (
    <div className="workspace-shell" data-phase={phase}>
      {showRollCall ? <RollCallStrip runId={runId ?? ''} delegates={delegatesQ.data ?? []} overview={rollCallQ.data} loading={rollCallQ.isLoading} /> : null}
      {showGsl ? <GSLQueuePanel runId={runId ?? ''} queue={gslQ.data} loading={gslQ.isLoading} /> : null}
      {children}
    </div>
  );
}

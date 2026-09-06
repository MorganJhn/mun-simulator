import type { LiveSignal } from '../types.js';
import { runKeys, workspaceFamily, workspaceKeys } from './query-keys.js';

/** §corrective F1: one signal → the query families it invalidates. Central
 * table (not an if/else chain) so live-signal coverage is testable and the
 * handler stays a pure projection of the envelope. §corrective S7: every
 * signal whose event changes blocking/control state also invalidates the
 * control query — the 1.5s control poll must not be the only refresh. */
export const INVALIDATIONS: Record<LiveSignal, (runId: string) => readonly (readonly unknown[])[]> = {
  'activity.updated': (runId) => [workspaceFamily(runId, 'activity')],
  'trace.updated': (runId) => [workspaceFamily(runId, 'activity-trace'), workspaceKeys.invocations(runId), workspaceKeys.toolCalls(runId), workspaceKeys.traces(runId), workspaceKeys.streamTraces(runId)],
  'step.committed': (runId) => [
    workspaceFamily(runId, 'steps'),
    workspaceFamily(runId, 'step-detail'),
    workspaceFamily(runId, 'events'),
    workspaceFamily(runId, 'state'),
    workspaceKeys.chairCapabilities(runId),
    workspaceKeys.documents(runId),
    workspaceKeys.invocations(runId),
    workspaceKeys.toolCalls(runId),
    workspaceKeys.context(runId),
    workspaceKeys.traces(runId),
    workspaceKeys.streamTraces(runId),
    workspaceKeys.substreams(runId),
    workspaceFamily(runId, 'substream'),
    workspaceFamily(runId, 'stream'),
    workspaceFamily(runId, 'stream-page'),
    // §corrective S7: a committed step changes the blocking/control state.
    workspaceKeys.control(runId),
    // Task 6: roll call + GSL views refresh on committed steps (close/approve etc. commit a step)
    workspaceKeys.rollCall(runId),
    workspaceKeys.gsl(runId),
  ],
  'run.status_changed': (runId) => [
    runKeys.run(runId),
    workspaceFamily(runId, 'events'),
    workspaceKeys.invocations(runId),
    workspaceKeys.substreams(runId),
    workspaceFamily(runId, 'substream'),
    workspaceFamily(runId, 'stream'),
    workspaceFamily(runId, 'stream-page'),
    workspaceKeys.rollCall(runId),
    workspaceKeys.gsl(runId),
  ],
  'run.control_updated': (runId) => [
    runKeys.run(runId),
    workspaceFamily(runId, 'events'),
    workspaceKeys.invocations(runId),
    workspaceKeys.substreams(runId),
    workspaceFamily(runId, 'substream'),
    workspaceFamily(runId, 'stream'),
    workspaceFamily(runId, 'stream-page'),
    // §corrective S7: the control query itself is stale after a control
    // update — invalidate it (the 1.5s poll must not be the only refresh).
    workspaceKeys.control(runId),
  ],
  'participation.updated': (runId) => [
    workspaceKeys.opportunities(runId, '*'),
    workspaceKeys.controllers(runId),
    // §corrective S7: a validated/rejected submission changes the blocking
    // state (awaiting_delegate_input → resumable) — refresh control.
    workspaceKeys.control(runId),
  ],
  'document.updated': (runId) => [
    workspaceKeys.documents(runId),
    workspaceFamily(runId, 'document'),
    workspaceFamily(runId, 'document-revisions'),
    workspaceFamily(runId, 'document-presentations'),
  ],
  'chair.capabilities_changed': (runId) => [workspaceKeys.chairCapabilities(runId)],
  'motion.updated': () => [],
  'session.updated': (runId) => [workspaceFamily(runId, 'presentation-questions')],
};

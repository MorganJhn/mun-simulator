/**
 * §remediation S4: participation lifecycle events reach the live edge the
 * moment the underlying state changes — window opened, submission
 * validated, submission consumed, window settled. These events drive the
 * frontend's `participation.updated` invalidation (stale-echo contract:
 * the participation inbox refreshes without any reload or step commit).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

type SpineEvent = { eventType: string; status?: string | undefined; payload: Record<string, unknown> };

describe('participation lifecycle live events (§remediation S4)', () => {
  it('emits opportunity_opened, submission_updated and window_closed at the moment each state changes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-live-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    await app.createRun({ scenarioId: 'motion-matrix', seed: 'live-echo', mode: 'mock', mockProfile: 'no_action' });
    const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}), app.spine);
    const delegateA = app.store.delegates(runId)[0]!.id;
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');

    const seen: SpineEvent[] = [];
    app.spine.subscribe((event) => {
      const runtime = event as { eventType: string; status?: string; payload: Record<string, unknown> };
      if (runtime.eventType.startsWith('delegate.')) seen.push({ eventType: runtime.eventType, status: runtime.status, payload: runtime.payload });
    });

    // Window opens when the human-controlled delegate hits the motion
    // window; the attempt defers with NO step commit.
    for (let i = 0; i < 60 && app.getRun(runId).phase !== 'motion_window'; i += 1) {
      await leasedAdvance(store, engine, runId);
    }
    if (app.getRun(runId).phase !== 'motion_window') throw new Error('Run did not reach the motion window.');
    const stepBefore = app.getRun(runId).stepSeq;
    const deferred = await leasedAdvance(store, engine, runId);
    expect(deferred.outcome).toBe('deferred');
    expect(app.getRun(runId).stepSeq).toBe(stepBefore);
    expect(seen.some((event) => event.eventType === 'delegate.opportunity_opened' && event.status === 'open')).toBe(true);

    // A validated submission is announced immediately — before any commit.
    const window = app.listParticipationWindows(runId, 'open').find((item) => item.kind === 'motion_intent')!;
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const submitted = app.submitDelegateAction(runId, actor, {
      opportunityId: window.id, delegateId: delegateA, actionType: 'motion_intent',
      payload: { opportunity_id: window.toolOpportunityId!, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 },
      expectedStepSeq: stepBefore, expectedPhase: app.getRun(runId).phase, expectedSessionId: null, expectedOpportunityRevision: window.revision,
      expectedContextVersion: window.contextVersion, commandId: 'live-echo-1',
    });
    expect(submitted.status).toBe('validated');
    const validated = seen.filter((event) => event.eventType === 'delegate.submission_updated' && event.status === 'validated');
    expect(validated).toHaveLength(1);
    expect(validated[0]!.payload).toMatchObject({ submissionId: submitted.id, delegateId: delegateA, windowId: window.id });

    // Consumption and settlement arrive with the committing attempt.
    const committed = await leasedAdvance(store, engine, runId);
    expect(committed.outcome).toBe('committed');
    expect(seen.some((event) => event.eventType === 'delegate.submission_updated' && event.status === 'consumed')).toBe(true);
    expect(seen.some((event) => event.eventType === 'delegate.window_closed' && event.status === 'settled' && event.payload.windowId === window.id)).toBe(true);
    expect(app.listParticipationWindows(runId, 'settled').some((item) => item.kind === 'motion_intent')).toBe(true);
    store.close();
  });

  it('announces a rejected submission without any state fiction', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-live-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    await app.createRun({ scenarioId: 'motion-matrix', seed: 'live-reject', mode: 'mock', mockProfile: 'no_action' });
    const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}), app.spine);
    const delegateA = app.store.delegates(runId)[0]!.id;
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    const seen: SpineEvent[] = [];
    app.spine.subscribe((event) => {
      const runtime = event as { eventType: string; status?: string; payload: Record<string, unknown> };
      if (runtime.eventType.startsWith('delegate.')) seen.push({ eventType: runtime.eventType, status: runtime.status, payload: runtime.payload });
    });
    for (let i = 0; i < 60 && app.getRun(runId).phase !== 'motion_window'; i += 1) {
      await leasedAdvance(store, engine, runId);
    }
    const stepBefore = app.getRun(runId).stepSeq;
    await leasedAdvance(store, engine, runId);
    const window = app.listParticipationWindows(runId, 'open').find((item) => item.kind === 'motion_intent')!;
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    // Stale revision → rejected; the event still announces the rejection.
    const rejected = app.submitDelegateAction(runId, actor, {
      opportunityId: window.id, delegateId: delegateA, actionType: 'motion_intent',
      payload: { opportunity_id: window.toolOpportunityId!, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 },
      expectedStepSeq: stepBefore, expectedPhase: app.getRun(runId).phase, expectedSessionId: null, expectedOpportunityRevision: window.revision + 7,
      expectedContextVersion: window.contextVersion, commandId: 'live-reject-1',
    });
    expect(rejected.status).toBe('rejected');
    const rejectedEvents = seen.filter((event) => event.eventType === 'delegate.submission_updated' && event.status === 'rejected');
    expect(rejectedEvents).toHaveLength(1);
    expect(rejectedEvents[0]!.payload).toMatchObject({ submissionId: rejected.id, windowId: window.id });
    store.close();
  });
});

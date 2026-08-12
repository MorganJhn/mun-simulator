/**
 * §Phase-7 unit coverage: controller-neutral delegate model.
 *
 * Delegates keep one active controller; participation windows are durable
 * opportunities opened around worker loops (never blocking); human action
 * submissions validate against committed state and settle without touching a
 * running worker; direct notes anchor to the latest committed step and stay
 * out of the public projection.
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

/** Run a throwing fn and return the error code property. */
const codeOf = (fn: () => void): string | undefined => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
};

async function freshRun(seed = 'delegate-unit'): Promise<{ store: HarnessDatabase; app: HarnessApplication }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-delegate-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile: 'no_action' });
  return { store, app };
}

describe('delegate control', () => {
  it('assigns exactly one active controller per delegate and ends it', async () => {
    const { store, app } = await freshRun('delegate-assign');
    const runs = store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>;
    const runId = runs[0]!.id;
    const delegateId = app.store.delegates(runId)[0]!.id;
    const assignment = app.assignDelegateController(runId, delegateId, 'human', 'principal-1');
    expect(assignment.controllerType).toBe('human');
    expect(assignment.status).toBe('active');
    expect(assignment.principalId).toBe('principal-1');
    // §corrective S7 (§9.1): a second write is a TRANSITION — the active
    // assignment is ended and the new controller inserted atomically;
    // exactly one effective row remains.
    const second = app.assignDelegateController(runId, delegateId, 'assisted', 'principal-2');
    expect(second.controllerType).toBe('assisted');
    expect(second.status).toBe('active');
    const afterTransition = app.listControllerAssignments(runId);
    expect(afterTransition.filter((row) => row.status === 'active')).toHaveLength(1);
    expect(afterTransition.find((row) => row.id === assignment.id)?.status).toBe('ended');
    // Ending returns the delegate to agent control.
    const ended = app.delegateControl(runId).endAssignment(runId, second.id);
    expect(ended.status).toBe('ended');
    const assignments = app.listControllerAssignments(runId);
    expect(assignments.filter((row) => row.status === 'active')).toHaveLength(0);
    store.close();
  });

  it('opens and settles participation windows around worker loops without blocking', async () => {
    const { store, app } = await freshRun('delegate-windows');
    const runs = store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>;
    const runId = runs[0]!.id;
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
    // Preparation steps have no participation windows; the motion window's
    // intent loops do.
    for (let i = 0; i < 40 && app.getRun(runId).phase !== 'motion_window'; i += 1) {
      await leasedAdvance(store, engine, runId);
    }
    // The motion_window step itself runs the intent loops; advance it.
    for (let i = 0; i < 4 && app.listParticipationWindows(runId).length === 0; i += 1) {
      await leasedAdvance(store, engine, runId);
    }
    const windows = app.listParticipationWindows(runId);
    expect(windows.length).toBeGreaterThan(0);
    const kinds = new Set(windows.map((window) => window.kind));
    expect(kinds.has('motion_intent')).toBe(true);
    // Every window reached a terminal state (settled or cancelled) — none
    // is left open, because no worker waits on a human.
    for (const window of windows) expect(['settled', 'cancelled']).toContain(window.status);
    store.close();
  });

  it('validates human submissions against committed state and a trusted actor only', async () => {
    const { store, app } = await freshRun('delegate-submit');
    const runs = store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>;
    const runId = runs[0]!.id;
    const delegateId = app.store.delegates(runId)[0]!.id;
    const run = app.getRun(runId);
    // A principal with no active assignment cannot submit at all (§6.3).
    const unauthorized = (): void => {
      app.submitDelegateAction(runId, { principalId: 'principal-1', delegateId, controllerType: 'human', assignmentId: 'asg_fake' }, {
        opportunityId: 'win_missing', delegateId, actionType: 'motion_intent', payload: { motionType: 'moderated_caucus' },
        expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
        expectedContextVersion: 1,
        commandId: 'sub-0',
      });
    };
    expect(codeOf(unauthorized)).toBe('delegate_control_forbidden');
    expect(app.listDelegateSubmissions(runId)).toHaveLength(0);

    // A valid actor (active human assignment) submits; the window is missing
    // so the submission is recorded as REJECTED, never validated.
    app.assignDelegateController(runId, delegateId, 'human', 'principal-1');
    const actor = app.delegateActorFor(runId, delegateId, 'principal-1');
    expect(actor).toMatchObject({ principalId: 'principal-1', delegateId, controllerType: 'human' });
    const bad = app.submitDelegateAction(runId, actor, {
      opportunityId: 'win_missing', delegateId, actionType: 'motion_intent', payload: { motionType: 'moderated_caucus' },
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1,
      commandId: 'sub-1',
    });
    expect(bad.status).toBe('rejected');
    // A submission with a stale step expectation is rejected.
    const stale = app.submitDelegateAction(runId, actor, {
      opportunityId: 'win_missing', delegateId, actionType: 'motion_intent', payload: { motionType: 'moderated_caucus' },
      expectedStepSeq: run.stepSeq + 99, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1,
      commandId: 'sub-2',
    });
    expect(stale.status).toBe('rejected');
    // A stale opportunity revision is rejected too (§8.4).
    // §corrective S5: the window carries its terminal-tool opportunity id
    // and authoritative context; the submission payload must echo both.
    const toolOpportunityId = `opp_motion_${run.stepSeq + 1}_${delegateId}`;
    const { window } = app.delegateControl(runId).openWindow(runId, 'motion_intent', 'all_required', null, run.stepSeq, [], toolOpportunityId, { kind: 'motion_intent', toolOpportunityId, terminalContract: { type: 'tool', primaryTool: 'raise_motion', allowNoAction: true }, allowedMotionTypes: ['moderated_caucus'], approvedDraftResolutions: [] });
    expect(window.revision).toBe(1);
    const staleRevision = app.submitDelegateAction(runId, actor, {
      opportunityId: window.id, delegateId, actionType: 'motion_intent', payload: { opportunity_id: toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 },
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 0,
      expectedContextVersion: 1,
      commandId: 'sub-4',
    });
    expect(staleRevision.status).toBe('rejected');
    // Correct revision against the open window: validated.
    const validated = app.submitDelegateAction(runId, actor, {
      opportunityId: window.id, delegateId, actionType: 'motion_intent', payload: { opportunity_id: toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 },
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1,
      commandId: 'sub-3',
    });
    expect(validated.status).toBe('validated');
    expect((validated as unknown as { principal_id: string }).principal_id).toBe('principal-1');
    // Consuming marks it consumed; repeats with the same command id replay.
    const consumed = app.delegateControl(runId).consumeSubmission(runId, validated.id);
    expect(consumed.status).toBe('consumed');
    // Ending the assignment revokes the actor: even a previously valid actor
    // id can no longer submit (§6.3).
    app.delegateControl(runId).endAssignment(runId, actor.assignmentId);
    const ended = (): void => {
      app.submitDelegateAction(runId, actor, {
        opportunityId: window.id, delegateId, actionType: 'motion_intent', payload: { motionType: 'moderated_caucus' },
        expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
        expectedContextVersion: 1,
        commandId: 'sub-5',
      });
    };
    expect(codeOf(ended)).toBe('delegate_control_forbidden');
    store.close();
  });

  it('stores direct notes anchored to the committed step, private to public', async () => {
    const { store, app } = await freshRun('delegate-notes');
    const runs = store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>;
    const runId = runs[0]!.id;
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
    await leasedAdvance(store, engine, runId); // one committed step anchors the note
    const delegateId = app.store.delegates(runId)[0]!.id;
    const note = app.sendDirectNote(runId, { senderDelegateId: delegateId, recipientKind: 'delegate', recipientJson: `{"delegateId":"${delegateId}"}`, subject: 'Drafting', text: 'Coordinate on the annex.' });
    expect(note.committed_step_id).toMatch(/^run_/);
    expect(note.text_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(app.listDirectNotes(runId)).toHaveLength(1);
    store.close();
  });

  it('revises and submits a position paper through the document substrate', async () => {
    const { store, app } = await freshRun('delegate-paper');
    const runs = store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>;
    const runId = runs[0]!.id;
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
    await leasedAdvance(store, engine, runId);
    const delegateId = app.store.delegates(runId)[0]!.id;
    const { documentId } = app.revisePositionPaper(runId, delegateId, { title: 'Position of the delegation', topic: 'Committee procedure', clauses: [{ section: 'operative', text: 'The committee should publish verification annexes.' }] });
    const paper = app.positionPaper(runId, delegateId);
    expect(paper).not.toBeNull();
    expect(paper!.document.documentType).toBe('position_paper');
    expect(paper!.document.ownerDelegateId).toBe(delegateId);
    expect(paper!.revisions.length).toBeGreaterThanOrEqual(1);
    app.submitPositionPaper(runId, delegateId);
    const after = app.positionPaper(runId, delegateId)!;
    expect(after.document.status).toBe('submitted');
    expect(documentId).toBe(after.document.id);
    store.close();
  });

  it('§corrective S7 (§9.6): concurrent transitions cannot create two effective rows', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-delegate-race-'));
    const dbPath = join(root, 'db.sqlite');
    // Two independent application instances over the SAME database file —
    // the partial unique index is the only cross-process guard.
    const storeA = new HarnessDatabase(dbPath);
    const storeB = new HarnessDatabase(dbPath);
    const appA = new HarnessApplication(storeA, SCENARIOS, join(root, 'exports'));
    const appB = new HarnessApplication(storeB, SCENARIOS, join(root, 'exports'));
    await appA.createRun({ scenarioId: 'motion-matrix', seed: 'delegate-race', mode: 'mock', mockProfile: 'no_action' });
    const runId = (storeA.db.prepare('SELECT id FROM runs').get() as { id: string }).id;
    const delegateId = storeA.delegates(runId)[0]!.id;
    const stepSeq = appA.getRun(runId).stepSeq;
    // Two independent application instances over the SAME database file —
    // the partial unique index is the only cross-process guard. Transitions
    // serialize: the second either sees the first's committed row and
    // transitions it (both fulfilled, one effective row remains) or races
    // the insert and fails with a typed conflict.
    const results = await Promise.allSettled([
      (async () => appA.changeDelegateController(runId, delegateId, 'human', stepSeq, 'principal-race'))(),
      (async () => appB.changeDelegateController(runId, delegateId, 'human', stepSeq, 'principal-race'))(),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') expect((result.reason as { code?: string }).code).toBe('conflict');
    }
    const effective = storeA.db.prepare("SELECT * FROM delegate_control_assignments WHERE run_id=? AND delegate_id=? AND status IN ('active','scheduled')").all(runId, delegateId) as Array<Record<string, unknown>>;
    expect(effective).toHaveLength(1);
    // The database-level invariant: a second effective row for the same
    // delegate is rejected outright (uq_delegate_control_effective).
    expect(() => storeA.db.prepare("INSERT INTO delegate_control_assignments (id,run_id,delegate_id,controller_type,principal_id,active_from_step_seq,status) VALUES ('asg_dup', ?, ?, 'human',NULL,0,'active')").run(runId, delegateId)).toThrow(/UNIQUE constraint failed/);
    // History stays valid: exactly one row — the winner's effective one (the
    // loser's transaction rolled back entirely, or its row was ended by the
    // serialized transition).
    const history = storeA.db.prepare('SELECT status FROM delegate_control_assignments WHERE run_id=? AND delegate_id=?').all(runId, delegateId) as Array<{ status: string }>;
    expect(history.filter((row) => row.status === 'active').length).toBe(1);
    expect(history.length).toBeLessThanOrEqual(2);
    storeA.close();
    storeB.close();
  });
});

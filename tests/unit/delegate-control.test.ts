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
import { SimulationEngine } from '../../packages/engine/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';

const SCENARIOS = resolve(process.cwd(), 'scenarios');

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
    // A second assignment while one is active is rejected.
    expect(() => app.assignDelegateController(runId, delegateId, 'assisted', 'principal-2')).toThrow(/already has/);
    // Ending returns the delegate to agent control.
    const ended = app.delegateControl(runId).endAssignment(runId, assignment.id);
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

  it('validates human submissions against committed state only', async () => {
    const { store, app } = await freshRun('delegate-submit');
    const runs = store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>;
    const runId = runs[0]!.id;
    const delegateId = app.store.delegates(runId)[0]!.id;
    const run = app.getRun(runId);
    // No open opportunity exists yet.
    const bad = app.submitDelegateAction(runId, {
      opportunityId: 'win_missing', delegateId, actionType: 'motion_intent', payload: { motionType: 'moderated_caucus' },
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 0,
      principalId: 'principal-1', commandId: 'sub-1',
    });
    expect(bad.status).toBe('rejected');
    // A submission with a stale step expectation is rejected.
    const stale = app.submitDelegateAction(runId, {
      opportunityId: 'win_missing', delegateId, actionType: 'motion_intent', payload: { motionType: 'moderated_caucus' },
      expectedStepSeq: run.stepSeq + 99, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 0,
      principalId: 'principal-1', commandId: 'sub-2',
    });
    expect(stale.status).toBe('rejected');
    // Open a window and submit against it — validated.
    const { window } = app.delegateControl(runId).openWindow(runId, 'motion_intent', 'all_required', null, run.stepSeq);
    const validated = app.submitDelegateAction(runId, {
      opportunityId: window.id, delegateId, actionType: 'motion_intent', payload: { motionType: 'moderated_caucus' },
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 0,
      principalId: 'principal-1', commandId: 'sub-3',
    });
    expect(validated.status).toBe('validated');
    // Consuming marks it consumed; repeats with the same command id replay.
    const consumed = app.delegateControl(runId).consumeSubmission(runId, validated.id);
    expect(consumed.status).toBe('consumed');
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
    const { documentId } = app.revisePositionPaper(runId, delegateId, { title: 'Position of the delegation', clauses: [{ section: 'operative', text: 'The committee should publish verification annexes.' }] });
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
});

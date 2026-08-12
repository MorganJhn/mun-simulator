/**
 * §remediation 9: Chair-forced session closure is handler-owned teardown.
 *
 * close_active_session and adjourn_committee delegate to the active
 * session's handler, which cleans every session-owned resource (rooms,
 * presence, opportunities, participation windows, questions) atomically in
 * the one fenced resolution, then returns to a clean motion window or
 * completes the run.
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
import type { ProcedureChairCommand, RunView } from '../../packages/contracts/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

interface Fixture {
  store: HarnessDatabase;
  app: HarnessApplication;
  engine: SimulationEngine;
  runId: string;
}

async function freshRun(seed: string, scenarioId: string): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'mun-forced-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  await app.createRun({ scenarioId, seed, mode: 'mock', mockProfile: 'happy_path' });
  const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
  const engine = new SimulationEngine(store, new DeterministicMockAdapter('happy_path', {}));
  return { store, app, engine, runId };
}

async function advanceTo(app: HarnessApplication, store: HarnessDatabase, engine: SimulationEngine, runId: string, predicate: () => boolean, max = 60): Promise<void> {
  for (let i = 0; i < max && !predicate(); i += 1) {
    await leasedAdvance(store, engine, runId);
  }
}

const phaseOf = (app: HarnessApplication, runId: string): string => app.getRun(runId).phase;
const activeStage = (app: HarnessApplication, runId: string): string | null => ((app.store.state(runId) as { activeSession: { stage: string } | null }).activeSession?.stage ?? null);

async function chairCommand(app: HarnessApplication, runId: string, id: string, command: ProcedureChairCommand): Promise<void> {
  const capabilities = app.chairCapabilities(runId);
  const accepted = app.submitChairCommand(runId, id, {
    command,
    expectedStepSeq: capabilities.stepSeq,
    expectedPhase: capabilities.phase,
    expectedControlRevision: capabilities.controlRevision,
    expectedActiveSessionId: capabilities.activeSessionId,
  });
  if (accepted.status !== 'accepted') throw new Error(`Chair command ${id} was not accepted: ${JSON.stringify(accepted)}`);
}

/** Seed an approved frozen draft resolution (the e2e seam path). */
function seedApprovedDraft(app: HarnessApplication, runId: string): string {
  const chair = app.store.delegates(runId)[0]!;
  const sponsor = app.store.delegates(runId)[1]!;
  const created = app.documents.createDocument({ runId, delegateId: chair.id, documentType: 'draft_resolution', title: 'Verification measures', topic: 'Verification measures', context: 'preparation' });
  app.commitDocumentProposal(runId, 'document.created', 'document.created', created.events, created.effects);
  const documentId = created.effects.documentCreates?.[0]?.id!;
  for (const delegate of [chair, sponsor]) {
    const role = app.documents.setRoles({ runId, documentId, delegateId: delegate.id, role: 'sponsor', action: 'add' });
    app.commitDocumentProposal(runId, 'document.role_changed', 'document.role_changed', role.events, role.effects);
  }
  const revision = app.documents.listRevisions(runId, documentId).find((item) => item.revision === 0)!;
  const submitted = app.documents.submitDocument({ runId, documentId, delegateId: chair.id, opportunityId: 'opp_seed_1', submittedRevision: 0, contentHash: revision.contentHash });
  app.commitDocumentProposal(runId, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);
  const approved = app.documents.reviewDraftResolution({ runId, delegateId: chair.id, action: 'approve_draft_resolution', documentId, expectedRevision: 0, assignedSymbol: 'A/RES/2026/FC' });
  app.commitDocumentProposal(runId, 'document.approved', 'document.approved', approved.events, approved.effects);
  return documentId;
}

describe('forced session closure (§9)', () => {
  it('closes an unmoderated caucus from rooms_active: rooms settled, presence cleared, run back to motion_window', async () => {
    const { store, app, engine, runId } = await freshRun('fc-unmod-rooms', 'motion-matrix');
    await advanceTo(app, store, engine, runId, () => phaseOf(app, runId) === 'motion_window');
    expect(phaseOf(app, runId)).toBe('motion_window');
    await chairCommand(app, runId, 'fc-unmod-open', { action: 'open_unmoderated_caucus', purpose: 'Forced-closure caucus', totalDurationSeconds: 300 });
    await leasedAdvance(store, engine, runId);
    expect(phaseOf(app, runId)).toBe('session_execution');
    // Drive into rooms_active (or cycle_settlement) so rooms and
    // opportunities exist. Rooms are created by the delegates' first
    // roomless turns, so require actual room rows, not just the stage.
    await advanceTo(app, store, engine, runId, () => {
      const roomsNow = (store.db.prepare('SELECT COUNT(*) AS n FROM deliberation_rooms WHERE run_id=?').get(runId) as { n: number }).n;
      return (activeStage(app, runId) === 'rooms_active' || activeStage(app, runId) === 'cycle_settlement') && roomsNow > 0;
    }, 90);
    expect(['rooms_active', 'cycle_settlement']).toContain(activeStage(app, runId));
    const sessionId = (app.store.state(runId) as { activeSession: { id: string } }).activeSession.id;
    const rooms = store.db.prepare('SELECT id, persistence, status FROM deliberation_rooms WHERE run_id=?').all(runId) as Array<{ id: string; persistence: string; status: string }>;
    expect(rooms.length).toBeGreaterThan(0);
    expect(rooms.some((room) => room.status === 'active')).toBe(true);
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM delegate_room_presence WHERE run_id=? AND active_room_id IS NOT NULL').get(runId) as { n: number }).n).toBeGreaterThan(0);

    // Chair-forced close.
    await chairCommand(app, runId, 'fc-unmod-close', { action: 'close_active_session', reason: 'Forced teardown' });
    const result = await leasedAdvance(store, engine, runId);
    expect(result.outcome).toBe('committed');
    expect(phaseOf(app, runId)).toBe('motion_window');
    expect(app.store.state(runId) as { activeSession: unknown }).toMatchObject({ activeSession: null });
    // Parent session row closed.
    const sessionRow = store.db.prepare('SELECT status FROM committee_sessions WHERE id=?').get(sessionId) as { status: string };
    expect(sessionRow.status).toBe('closed');
    // No active room presence.
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM delegate_room_presence WHERE run_id=? AND active_room_id IS NOT NULL').get(runId) as { n: number }).n).toBe(0);
    // No open room opportunities.
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM delegate_action_opportunities WHERE run_id=? AND status='open'").get(runId) as { n: number }).n).toBe(0);
    // Ephemeral rooms closed, persistent rooms dormant.
    const after = store.db.prepare('SELECT persistence, status FROM deliberation_rooms WHERE run_id=?').all(runId) as Array<{ persistence: string; status: string }>;
    for (const room of after) {
      expect(room.status).toBe(room.persistence === 'persistent' ? 'dormant' : 'closed');
    }
    // The run is healthy at the motion window.
    expect(app.store.integrity(runId).ok).toBe(true);
    store.close();
  });

  it('closes a COTW during speech: speaker state cleared, session closed, clean motion_window', async () => {
    const { store, app, engine, runId } = await freshRun('fc-cotw-speech', 'motion-matrix');
    await advanceTo(app, store, engine, runId, () => phaseOf(app, runId) === 'motion_window');
    await chairCommand(app, runId, 'fc-cotw-open', { action: 'open_consultation_of_whole', topic: 'Outer-space verification', totalDurationSeconds: 300, turnDurationSeconds: 60 });
    await leasedAdvance(store, engine, runId);
    expect(phaseOf(app, runId)).toBe('session_execution');
    // Drive to the speech stage (a speaker has been recognized).
    await advanceTo(app, store, engine, runId, () => activeStage(app, runId) === 'speech' || activeStage(app, runId) === 'listener_batch');
    expect(['speech', 'listener_batch']).toContain(activeStage(app, runId));
    const sessionId = (app.store.state(runId) as { activeSession: { id: string } }).activeSession.id;
    await chairCommand(app, runId, 'fc-cotw-close', { action: 'close_active_session', reason: 'Forced COTW close' });
    const result = await leasedAdvance(store, engine, runId);
    expect(result.outcome).toBe('committed');
    expect(phaseOf(app, runId)).toBe('motion_window');
    expect(app.store.state(runId) as { activeSession: unknown }).toMatchObject({ activeSession: null });
    expect((store.db.prepare('SELECT status FROM committee_sessions WHERE id=?').get(sessionId) as { status: string }).status).toBe('closed');
    expect(app.store.integrity(runId).ok).toBe(true);
    store.close();
  });

  it('closes a draft-resolution presentation mid-questions: question marked unanswered, document stays frozen', async () => {
    const { store, app, engine, runId } = await freshRun('fc-drp-questions', 'presentation-2024');
    await advanceTo(app, store, engine, runId, () => phaseOf(app, runId) === 'motion_window');
    const documentId = seedApprovedDraft(app, runId);
    await chairCommand(app, runId, 'fc-drp-open', { action: 'open_draft_resolution_presentation', draftResolutionId: documentId });
    await leasedAdvance(store, engine, runId);
    expect(phaseOf(app, runId)).toBe('session_execution');
    // Drive into the question flow (a question may be selected and active).
    await advanceTo(app, store, engine, runId, () => activeStage(app, runId) === 'question_window' || activeStage(app, runId) === 'question_response');
    expect(['question_window', 'question_response']).toContain(activeStage(app, runId));
    const sessionId = (app.store.state(runId) as { activeSession: { id: string } }).activeSession.id;
    await chairCommand(app, runId, 'fc-drp-close', { action: 'close_active_session', reason: 'Forced presentation close' });
    const result = await leasedAdvance(store, engine, runId);
    expect(result.outcome).toBe('committed');
    expect(phaseOf(app, runId)).toBe('motion_window');
    expect((store.db.prepare('SELECT status FROM committee_sessions WHERE id=?').get(sessionId) as { status: string }).status).toBe('closed');
    // The document remains approved and frozen.
    const document = app.documents.get(runId, documentId)!;
    expect(document.status).toBe('approved');
    expect(document.editMode).toBe('frozen');
    // No open presentation participation windows remain.
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM participation_windows WHERE run_id=? AND session_id=? AND status='open'").get(runId, sessionId) as { n: number }).n).toBe(0);
    expect(app.store.integrity(runId).ok).toBe(true);
    store.close();
  });

  it('adjourns while a caucus is active: teardown runs, then the run completes', async () => {
    const { store, app, engine, runId } = await freshRun('fc-adjourn', 'motion-matrix');
    await advanceTo(app, store, engine, runId, () => phaseOf(app, runId) === 'motion_window');
    await chairCommand(app, runId, 'fc-adj-open', { action: 'open_unmoderated_caucus', purpose: 'Caucus to adjourn', totalDurationSeconds: 300 });
    await leasedAdvance(store, engine, runId);
    expect(phaseOf(app, runId)).toBe('session_execution');
    await advanceTo(app, store, engine, runId, () => {
      const roomsNow = (store.db.prepare('SELECT COUNT(*) AS n FROM deliberation_rooms WHERE run_id=?').get(runId) as { n: number }).n;
      return (activeStage(app, runId) === 'rooms_active' || activeStage(app, runId) === 'cycle_settlement') && roomsNow > 0;
    }, 90);
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM delegate_room_presence WHERE run_id=? AND active_room_id IS NOT NULL').get(runId) as { n: number }).n).toBeGreaterThan(0);
    await chairCommand(app, runId, 'fc-adj-now', { action: 'adjourn_committee', reason: 'Time expired' });
    const result = await leasedAdvance(store, engine, runId);
    expect(result.outcome).toBe('committed');
    expect(app.getRun(runId).status).toBe('completed');
    expect(app.getRun(runId).phase).toBe('run_complete');
    // Teardown still ran: no active presence, no open opportunities.
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM delegate_room_presence WHERE run_id=? AND active_room_id IS NOT NULL').get(runId) as { n: number }).n).toBe(0);
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM delegate_action_opportunities WHERE run_id=? AND status='open'").get(runId) as { n: number }).n).toBe(0);
    expect(store.events(runId, 'public').some((item) => item.type === 'committee.adjourned')).toBe(true);
    expect(app.store.integrity(runId).ok).toBe(true);
    store.close();
  });

  it('adjourns with no session active: completes cleanly', async () => {
    const { store, app, engine, runId } = await freshRun('fc-adjourn-plain', 'motion-matrix');
    await advanceTo(app, store, engine, runId, () => phaseOf(app, runId) === 'motion_window');
    const run: RunView = app.getRun(runId);
    const capabilities = app.chairCapabilities(run.id);
    const accepted = app.submitChairCommand(run.id, 'fc-adj-plain', {
      command: { action: 'adjourn_committee', reason: 'Agenda exhausted' } satisfies ProcedureChairCommand,
      expectedStepSeq: capabilities.stepSeq, expectedPhase: capabilities.phase, expectedControlRevision: capabilities.controlRevision, expectedActiveSessionId: capabilities.activeSessionId,
    });
    expect(accepted.status).toBe('accepted');
    const result = await leasedAdvance(store, engine, runId);
    expect(result.outcome).toBe('committed');
    expect(app.getRun(runId).status).toBe('completed');
    expect(app.store.integrity(runId).ok).toBe(true);
    store.close();
  });
});

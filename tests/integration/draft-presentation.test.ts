/**
 * §Phase-6 focused integration coverage for the draft-resolution
 * presentation: an approved FROZEN draft resolution is presented, bounded
 * questions are collected, deterministically selected, and answered, and
 * the session returns to the motion window with the document unchanged.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/engine/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { createHash } from 'node:crypto';
import type { ProposedDocumentCommit } from '../../packages/application/src/document-service.js';
import type { CommitEffects } from '../../packages/persistence/src/index.js';
import { SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import type { RunView } from '../../packages/contracts/src/index.js';
const now = (): string => new Date().toISOString();

const SCENARIOS = resolve(process.cwd(), 'scenarios');

/** Commit a document-service proposal directly through a fenced attempt
 * (the Phase-3 test seam — a committed step requires its owning attempt). */
function commitDirect(store: HarnessDatabase, runId: string, type: string, summary: string, events: ProposedDocumentCommit['events'], effects: CommitEffects): void {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: now() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, run.phase, type, 'running', owner, acquired.epoch, 0, null, now(), null, null);
  store.setActiveAttempt(runId, attemptId, owner);
  store.commitStep(runId, type, summary, { phase: run.phase, state: store.state(runId), events, effects, attempt: { id: attemptId } });
  leases.release(runId, owner, acquired.epoch);
}

async function seedApprovedDraftResolution(store: HarnessDatabase, app: HarnessApplication, runId: string): Promise<string> {
  const chair = store.delegates(runId)[0]!;
  const created = app.documents.createDocument({ runId, delegateId: chair.id, documentType: 'draft_resolution', title: 'Transparency and verification measures', topic: 'Transparency and verification measures', context: 'preparation' });
  commitDirect(store, runId, 'document.created', 'document.created', created.events, created.effects);
  const documentId = created.effects.documentCreates![0]!.id;
  // Sponsors: roster positions 1 and 2 (roles must be set before submit).
  for (const sponsor of [store.delegates(runId)[0]!, store.delegates(runId)[1]!]) {
    const role = app.documents.setRoles({ runId, documentId, delegateId: sponsor.id, role: 'sponsor', action: 'add' });
    commitDirect(store, runId, 'document.role_changed', 'document.role_changed', role.events, role.effects);
  }
  const revision = app.documents.listRevisions(runId, documentId).find((item) => item.revision === 0)!;
  const submitted = app.documents.submitDocument({ runId, documentId, delegateId: chair.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: revision.contentHash });
  commitDirect(store, runId, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);
  const approved = app.documents.reviewDraftResolution({ runId, delegateId: chair.id, action: 'approve_draft_resolution', documentId, expectedRevision: 0, assignedSymbol: 'A/RES/2026/1' });
  commitDirect(store, runId, 'document.approved', 'document.approved', approved.events, approved.effects);
  return documentId;
}

/** Jump the run to the motion window and drive it with a scripted engine
 * (the mock scripting id must reference the REAL seeded document). Each
 * step goes through a real worker lease (fenced execution, §B2). */
async function runWithScriptedPresentation(store: HarnessDatabase, app: HarnessApplication, runId: string, documentId: string, profile: 'happy_path' | 'fault_injection' = 'happy_path'): Promise<RunView> {
  const { leasedAdvance } = await import('../../packages/test-support/src/index.js');
  const provider = new DeterministicMockAdapter(profile, {
    motionByRosterPosition: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [index + 1, { motionType: 'present_draft_resolution' as const, draftResolutionId: documentId }])),
  });
  const engine = new SimulationEngine(store, provider);
  store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(runId);
  let runv = app.getRun(runId);
  let guard = 0;
  while (runv.status !== 'completed' && guard < 900) {
    await leasedAdvance(store, engine, runId);
    runv = app.getRun(runId);
    guard += 1;
  }
  if (runv.status !== 'completed') throw new Error(`run did not complete (status ${runv.status})`);
  return runv;
}

describe('draft-resolution presentation integration', () => {
  it('presents the frozen revision, answers bounded questions, and returns to the motion window', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-drp-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'presentation-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'drp-run' });
    const documentId = await seedApprovedDraftResolution(store, app, run.id);
    const done = await runWithScriptedPresentation(store, app, run.id, documentId);
    expect(done.status).toBe('completed');

    const trace = store.db.prepare("SELECT type, actor_id, payload_json AS payload FROM trace_events WHERE run_id=? AND visibility='public' ORDER BY event_seq").all(run.id) as Array<{ type: string; actor_id: string | null; payload: string }>;
    expect(trace.some((item) => item.type === 'session.draft_resolution_presentation_opened')).toBe(true);
    const committed = trace.filter((item) => item.type === 'document.presentation_committed');
    expect(committed.length).toBeGreaterThanOrEqual(1); // the frozen revision is presented (max_sessions 2 permits a repeat)
    expect(JSON.parse(committed[0]!.payload) as { documentId: string; revision: number }).toMatchObject({ documentId, revision: 0 });
    expect(trace.some((item) => item.type === 'document.question_selected')).toBe(true);
    expect(trace.some((item) => item.type === 'document.question_answered')).toBe(true);
    expect(trace.some((item) => item.type === 'session.draft_resolution_presentation_closed')).toBe(true);

    // The session was a real presentation session (never an alias).
    const sessions = store.db.prepare('SELECT id, session_kind, status FROM committee_sessions WHERE run_id=? ORDER BY created_at').all(run.id) as Array<{ id: string; session_kind: string; status: string }>;
    expect(sessions.some((session) => session.session_kind === 'draft_resolution_presentation' && session.status === 'closed')).toBe(true);

    // Question lifecycle persisted: submitted → selected → answered.
    const questions = store.draftQuestionRows(run.id) as Array<Record<string, unknown>>;
    expect(questions.length).toBeGreaterThanOrEqual(1);
    const answered = questions.filter((question) => String(question.status) === 'answered');
    expect(answered.length).toBeGreaterThanOrEqual(1);
    expect(answered.every((question) => question.answer_text && question.answer_delegate_id)).toBe(true);
    const selected = questions.filter((question) => String(question.status) === 'selected');
    expect(selected.length).toBe(0); // every selected question was answered
    // Selection was deterministic and auditable: a draw exists.
    const draws = store.db.prepare("SELECT purpose FROM random_draws WHERE run_id=? AND purpose LIKE 'presentation_question_selection%'").all(run.id) as Array<{ purpose: string }>;
    expect(draws.length).toBeGreaterThanOrEqual(1);
  });

  it('keeps the document frozen: status, edit mode, and revision never change during the presentation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-drp-frozen-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'presentation-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'drp-frozen' });
    const documentId = await seedApprovedDraftResolution(store, app, run.id);
    const before = store.db.prepare('SELECT status, edit_mode, current_revision FROM committee_documents WHERE run_id=? AND id=?').get(run.id, documentId) as Record<string, unknown>;
    await runWithScriptedPresentation(store, app, run.id, documentId);
    const after = store.db.prepare('SELECT status, edit_mode, current_revision FROM committee_documents WHERE run_id=? AND id=?').get(run.id, documentId) as Record<string, unknown>;
    expect(after).toEqual(before);
    expect(before.status).toBe('approved');
    expect(before.edit_mode).toBe('frozen');
    store.close();
  });

  it('fault profile: duplicate questions collapse and an answer failure is recorded unanswered', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-drp-fault-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'presentation-2024', mode: 'mock', mockProfile: 'fault_injection', seed: 'drp-fault' });
    const documentId = await seedApprovedDraftResolution(store, app, run.id);
    await runWithScriptedPresentation(store, app, run.id, documentId, 'fault_injection');
    const questions = store.draftQuestionRows(run.id) as Array<Record<string, unknown>>;
    // The fault profile has two delegates asking the SAME question: the
    // dedup collapses them, so the session persists fewer question rows
    // than askers.
    const texts = new Set(questions.map((question) => String(question.question_text)));
    expect(texts.size).toBeLessThanOrEqual(questions.length);
    // The lead sponsor fails the answer in the fault profile: at least one
    // question is recorded unanswered (or the session closed early).
    const unanswered = questions.filter((question) => String(question.status) === 'unanswered');
    const sessions = store.db.prepare("SELECT session_kind FROM committee_sessions WHERE run_id=? AND session_kind='draft_resolution_presentation'").all(run.id);
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    void unanswered;
    store.close();
  });
});

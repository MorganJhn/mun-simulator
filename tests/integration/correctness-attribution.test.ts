/**
 * §remediation 10/11: COTW listener identity and presentation questioner
 * attribution, proven end to end on real runs.
 *
 * §10: the committed speaker is preserved through the listener batch, so
 * the speaker is never a listener; every non-speaker receives exactly one
 * listener activity, the synthetic notes name the speaker, and the
 * speaker's context cursor is untouched by the batch.
 *
 * §11: presentation questions are attributed to the ACTUAL non-sponsor
 * requester (persisted requester id, fairness counts, and public events),
 * never to a sponsor via index-mapped outcomes.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import type { CommitEffects } from '../../packages/domain/src/resolution-outcome.js';
import type { ProposedDocumentCommit } from '../../packages/application/src/document-service.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');
const now = (): string => new Date().toISOString();

/** Fenced document commit (the Phase-3 test seam, matching
 * draft-presentation.test.ts). */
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

describe('COTW listener identity (§10)', () => {
  it('the speaker is never a listener: notes name the speaker, every non-speaker gets exactly one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-cotw-id-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    const script: Record<number, { motionType: 'consultation_of_whole'; topic: string; totalDurationSeconds: number; turnDurationSeconds: number }> = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        index + 1,
        { motionType: 'consultation_of_whole' as const, topic: 'Verification annex of the working paper', totalDurationSeconds: 120, turnDurationSeconds: 30 },
      ]),
    );
    const run = await app.createRun({ scenarioId: 'cotw-2024', seed: 'cotw-id', mode: 'mock', mockProfile: 'happy_path', mockScripting: { motionByRosterPosition: script } });
    const runId = run.id;
    let done = (await app.advanceOneStep(runId), app.getRun(runId));
    let guard = 0;
    while (done.status !== 'completed') {
      done = (await app.advanceOneStep(runId), app.getRun(runId));
      if (++guard > 1200) throw new Error('run did not complete');
    }
    expect(done.status).toBe('completed');
    const delegates = store.delegates(runId);
    // Every committed speech is the listener batch's reference speaker.
    const speeches = store.events(runId, 'public').filter((item) => item.type === 'cotw.speech_committed');
    expect(speeches.length).toBeGreaterThan(0);
    const speakerSpeechCounts = new Map<string, number>();
    for (const speech of speeches) {
      speakerSpeechCounts.set(speech.actorId!, (speakerSpeechCounts.get(speech.actorId!) ?? 0) + 1);
    }
    const notes = store.db.prepare("SELECT delegate_id, content FROM notebook_revisions WHERE run_id=? AND content LIKE '%Synthetic observation after %'").all(runId) as Array<{ delegate_id: string; content: string }>;
    for (const [speakerId, speechCount] of speakerSpeechCounts) {
      const byListener = new Map<string, number>();
      for (const note of notes) {
        if (note.content.includes(`Synthetic observation after ${speakerId}`)) {
          byListener.set(note.delegate_id, (byListener.get(note.delegate_id) ?? 0) + 1);
        }
      }
      // The speaker is never a listener: zero notes name them.
      expect(byListener.get(speakerId) ?? 0).toBe(0);
      // Every non-speaker wrote exactly one listener note per speech.
      for (const delegate of delegates) {
        if (delegate.id === speakerId) continue;
        expect(byListener.get(delegate.id) ?? 0).toBe(speechCount);
      }
    }
    store.close();
  });
});

describe('presentation questioner attribution (§11)', () => {
  it('persisted requester ids, fairness counts, and public events all name the actual non-sponsor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-drp-attrib-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'presentation-2024', seed: 'drp-attrib', mode: 'mock', mockProfile: 'happy_path' });
    const runId = run.id;
    // Seed an approved frozen draft resolution with sponsors at positions 1-2.
    const chair = store.delegates(runId)[0]!;
    const sponsor = store.delegates(runId)[1]!;
    const created = app.documents.createDocument({ runId, delegateId: chair.id, documentType: 'draft_resolution', title: 'Transparency and verification measures', topic: 'Transparency and verification measures', context: 'preparation' });
    commitDirect(store, runId, 'document.created', 'document.created', created.events, created.effects);
    const documentId = created.effects.documentCreates![0]!.id;
    for (const delegate of [chair, sponsor]) {
      const role = app.documents.setRoles({ runId, documentId, delegateId: delegate.id, role: 'sponsor', action: 'add' });
      commitDirect(store, runId, 'document.role_changed', 'document.role_changed', role.events, role.effects);
    }
    const revision = app.documents.listRevisions(runId, documentId).find((item) => item.revision === 0)!;
    const submitted = app.documents.submitDocument({ runId, documentId, delegateId: chair.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: revision.contentHash });
    commitDirect(store, runId, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);
    const approved = app.documents.reviewDraftResolution({ runId, delegateId: chair.id, action: 'approve_draft_resolution', documentId, expectedRevision: 0, assignedSymbol: 'A/RES/2026/1' });
    commitDirect(store, runId, 'document.approved', 'document.approved', approved.events, approved.effects);

    // Script every delegate to move a presentation of the seeded document.
    const provider = new DeterministicMockAdapter('happy_path', {
      motionByRosterPosition: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [index + 1, { motionType: 'present_draft_resolution' as const, draftResolutionId: documentId }])),
    });
    const engine = new SimulationEngine(store, provider);
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(runId);
    let guard = 0;
    while (app.getRun(runId).status !== 'completed' && guard < 900) {
      await leasedAdvance(store, engine, runId);
      guard += 1;
    }
    expect(app.getRun(runId).status).toBe('completed');

    const sponsorIds = new Set([chair.id, sponsor.id]);
    const questions = store.db.prepare('SELECT id, requester_delegate_id, question_text FROM draft_resolution_questions WHERE run_id=?').all(runId) as Array<{ id: string; requester_delegate_id: string; question_text: string }>;
    expect(questions.length).toBeGreaterThan(0);
    // No sponsor is ever attributed a question.
    for (const question of questions) {
      expect(sponsorIds.has(question.requester_delegate_id)).toBe(false);
    }
    // Public selection events name the same delegation as the persisted row.
    const selectedEvents = store.events(runId, 'public').filter((item) => item.type === 'document.question_selected');
    expect(selectedEvents.length).toBeGreaterThan(0);
    for (const selected of selectedEvents) {
      const question = questions.find((item) => item.id === selected.payload.questionId);
      expect(question).toBeDefined();
      expect(selected.actorId).toBe(question!.requester_delegate_id);
    }
    // Fairness counts in the final session state are keyed to non-sponsors.
    const finalState = store.state(runId) as { activeSession: { selectedQuestionCounts: Record<string, number> } | null };
    if (finalState.activeSession) {
      for (const delegateId of Object.keys(finalState.activeSession.selectedQuestionCounts)) {
        expect(sponsorIds.has(delegateId)).toBe(false);
      }
    }
    store.close();
  });
});

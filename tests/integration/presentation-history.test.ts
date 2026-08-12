/**
 * §audit DOC-03 (§17): presentation history is scoped document → sessions →
 * that session's committed events → that session's questions. A run that
 * presents two resolutions, or one resolution twice, returns internally
 * consistent history — never the same event collection on every session.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

describe('§17 presentation history association (DOC-03)', () => {
  it('joins document → presentation sessions → that session’s events and questions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-preshist-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    await app.createRun({ scenarioId: 'motion-matrix', seed: 'pres-hist', mode: 'mock', mockProfile: 'no_action' });
    const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
    const now = new Date().toISOString();

    // One committed step to anchor rows.
    store.db.prepare('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(`${runId}_step_000001`, runId, 1, 'preparation.completed', 'committed', 'seed', now, now);

    const delegateA = store.delegates(runId)[0]!.id;

    // Two documents: A (presented TWICE) and B (presented once).
    for (const [index, documentId] of ['doc_a', 'doc_b'].entries()) {
      store.db.prepare('INSERT INTO committee_documents(id,run_id,document_type,status,edit_mode,title,topic,owner_delegate_id,primary_room_id,created_by_delegate_id,created_step_id,current_revision,submitted_revision,submitted_content_hash,submitted_step_id,reviewed_step_id,approved_step_id,rejection_code,rejection_summary,visibility_scope,workflow_kind,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?,?,?,?)')
        .run(documentId, runId, 'draft_resolution', 'approved', 'frozen', `Doc ${index + 1}`, 't', delegateA, null, delegateA, `${runId}_step_000001`, 1, 'public', 'standard', now, now);
    }

    // Sessions: doc_a first presentation, doc_b presentation, doc_a repeated.
    const sessions = ['ses_a1', 'ses_b1', 'ses_a2'].map((id, index) => {
      const documentId = id.startsWith('ses_a') ? 'doc_a' : 'doc_b';
      const config = { id: `${runId}_${id}`, kind: 'draft_resolution_presentation', stage: 'closing', status: 'completed', topic: 't', totalSeconds: 300, remainingSeconds: 0, origin: { type: 'passed_motion' }, suspendedPhase: 'motion_window', returnPhase: 'motion_window', openedStepSeq: 1, draftResolutionId: documentId, approvedRevision: index + 1, presentingSponsorIds: [], leadSponsorId: delegateA, presentationCompleted: true, questionCount: 0, maxQuestions: 2, selectedQuestionCounts: {}, pendingQuestionIds: [], activeQuestionId: null };
      const sessionBranch = store.timelines.activeBranch(runId)!.id;
      store.db.prepare('INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,origin_ref_id,suspended_phase,return_phase,config_json,opened_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(config.id, runId, sessionBranch, 'draft_resolution_presentation', 'completed', 'closing', 't', 300, 0, 'passed_motion', null, 'motion_window', 'motion_window', JSON.stringify(config), `${runId}_step_000001`, now);
      return { id: config.id, documentId };
    });

    // Committed presentation events: one per session, document-scoped.
    const eventRows = [
      { id: 'evt_a1', sessionId: `${runId}_ses_a1`, documentId: 'doc_a', revision: 1, actorId: delegateA, seq: 1 },
      { id: 'evt_b1', sessionId: `${runId}_ses_b1`, documentId: 'doc_b', revision: 2, actorId: delegateA, seq: 2 },
      { id: 'evt_a2', sessionId: `${runId}_ses_a2`, documentId: 'doc_a', revision: 3, actorId: delegateA, seq: 3 },
    ];
    for (const row of eventRows) {
      store.db.prepare('INSERT INTO trace_events(id,run_id,step_id,event_seq,public_seq,visibility,type,actor_id,content,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(row.id, runId, `${runId}_step_000001`, row.seq, row.seq, 'public', 'document.presentation_committed', row.actorId, 'presented', JSON.stringify({ documentId: row.documentId, sessionId: row.sessionId, revision: row.revision, highlightedClauseIds: ['cl_1'] }), now);
    }

    // Questions: one per session (per-session rows already exist in the model).
    for (const [index, session] of sessions.entries()) {
      store.db.prepare('INSERT INTO draft_resolution_questions(id,run_id,session_id,document_id,requester_delegate_id,question_text,question_hash,clause_id,status,selected_step_id,answered_step_id,answer_delegate_id,answer_text,answer_hash,created_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,?,?)')
        .run(`q_${session.id}`, runId, session.id, session.documentId, delegateA, `Question for ${session.id}?`, `hash_${index}`, null, 'selected', `${runId}_step_000001`, now);
    }

    // doc_a history: exactly the two doc_a sessions, each with ONLY its own
    // committed event and ONLY its own question — never the other's.
    const historyA = app.presentationHistory(runId, 'doc_a', 'operator_audit');
    expect(historyA.map((entry) => entry.sessionId).sort()).toEqual([`${runId}_ses_a1`, `${runId}_ses_a2`]);
    const byId = new Map(historyA.map((entry) => [entry.sessionId, entry]));
    expect(byId.get(`${runId}_ses_a1`)!.committed).toHaveLength(1);
    expect(byId.get(`${runId}_ses_a1`)!.committed[0]).toMatchObject({ revision: 1 });
    expect(byId.get(`${runId}_ses_a1`)!.questions).toHaveLength(1);
    expect(byId.get(`${runId}_ses_a2`)!.committed).toHaveLength(1);
    expect(byId.get(`${runId}_ses_a2`)!.committed[0]).toMatchObject({ revision: 3 });
    expect(byId.get(`${runId}_ses_a2`)!.questions).toHaveLength(1);
    // The doc_b session is NOT part of doc_a's history.
    expect(historyA.some((entry) => entry.sessionId === `${runId}_ses_b1`)).toBe(false);

    // doc_b history: only the doc_b session, with the doc_b event.
    const historyB = app.presentationHistory(runId, 'doc_b', 'operator_audit');
    expect(historyB.map((entry) => entry.sessionId)).toEqual([`${runId}_ses_b1`]);
    expect(historyB[0]!.committed).toHaveLength(1);
    expect(historyB[0]!.committed[0]).toMatchObject({ revision: 2 });
    expect(historyB[0]!.questions).toHaveLength(1);

    // A repeated presentation is NOT collapsed: two distinct sessions, each
    // carrying exactly one committed revision.
    expect(historyA.length).toBe(2);
    expect(historyA.flatMap((entry) => entry.committed)).toHaveLength(2);
    store.close();
  });
});

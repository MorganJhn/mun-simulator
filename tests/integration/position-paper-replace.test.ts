/**
 * §audit DOC-01 (§15): position-paper revision REPLACES the prior draft via a
 * document-diff (edit matching clauses, delete removed, add new, move
 * reordered) — never an additive replay with regenerated ids. Multi-revision
 * tests: create, replace, reorder.
 * §audit DOC-02 (§16): the fenced-commit primitive owns the actual epoch in
 * the attempt id, retry ordinals, failure terminalization, and finally-
 * release (a failed commit never leaks the lease or blocks the next one).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { executeFencedSystemCommit } from '../../packages/application/src/fenced-commit.js';
import { positionPaperReplaceOperations } from '../../packages/domain/src/document-operations.js';
import type { ResolutionDocumentContent } from '../../packages/domain/src/documents.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

async function freshRun(seed: string) {
  const root = mkdtempSync(join(tmpdir(), 'mun-doc-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile: 'no_action' });
  const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
  const delegateId = store.delegates(runId)[0]!.id;
  return { store, app, runId, delegateId };
}

describe('§15 position-paper replace semantics (DOC-01)', () => {
  it('diff: edit matching, delete removed, add new, move reordered', () => {
    const content: ResolutionDocumentContent = {
      title: 'Old title',
      topic: 't',
      preambulatoryClauses: [],
      operativeClauses: [
        { id: 'cl_doc_1', kind: 'operative', orderKey: 'o1', text: 'Alpha', revision: 2, subclauses: [] },
        { id: 'cl_doc_2', kind: 'operative', orderKey: 'o2', text: 'Beta', revision: 1, subclauses: [] },
      ],
    };
    const operations = positionPaperReplaceOperations(content, {
      title: 'New title',
      topic: 't',
      clauses: [
        { section: 'operative', text: 'Beta' },
        { section: 'operative', text: 'Gamma' },
        { section: 'operative', text: 'Alpha' },
      ],
    }, 'doc_1', 4);
    // set_title, then moves before adds (moves run first so every new
    // clause lands after its kept anchor's FINAL position).
    expect(operations).toEqual([
      { type: 'set_title', expectedDocumentRevision: 4, title: 'New title' },
      { type: 'move_clause', clauseId: 'cl_doc_2', afterClauseId: null },
      { type: 'move_clause', clauseId: 'cl_doc_1', afterClauseId: 'cl_doc_2' },
      { type: 'add_clause', clauseId: 'cl_doc_1_p1', section: 'operative', afterClauseId: 'cl_doc_2', text: 'Gamma' },
    ]);
  });

  it('diff: edited text becomes edit_clause, removed clauses become delete_clause', () => {
    const content: ResolutionDocumentContent = {
      title: 'T',
      topic: 't',
      preambulatoryClauses: [],
      operativeClauses: [
        { id: 'cl_doc_1', kind: 'operative', orderKey: 'o1', text: 'Alpha', revision: 1, subclauses: [] },
        { id: 'cl_doc_2', kind: 'operative', orderKey: 'o2', text: 'Beta', revision: 1, subclauses: [] },
      ],
    };
    const operations = positionPaperReplaceOperations(content, {
      title: 'T',
      topic: 't',
      clauses: [{ section: 'operative', text: 'Alpha revised' }],
    }, 'doc_1', 2);
    expect(operations).toContainEqual({ type: 'edit_clause', clauseId: 'cl_doc_1', expectedClauseRevision: 1, text: 'Alpha revised' });
    expect(operations).toContainEqual({ type: 'delete_clause', clauseId: 'cl_doc_2', expectedClauseRevision: 1 });
    expect(operations.filter((op) => op.type === 'add_clause')).toHaveLength(0);
  });

  it('a full replacement through the app never duplicates ids and never leaves stale clauses', async () => {
    const { store, app, runId, delegateId } = await freshRun('pos-replace');
    const first = app.revisePositionPaper(runId, delegateId, {
      title: 'Position of the delegation',
      topic: 'Security',
      clauses: [
        { section: 'preambulatory', text: 'Preamble one.' },
        { section: 'operative', text: 'Operative one.' },
        { section: 'operative', text: 'Operative two.' },
      ],
    });
    const second = app.revisePositionPaper(runId, delegateId, {
      title: 'Position of the delegation (revised)',
      topic: 'Security',
      clauses: [
        { section: 'preambulatory', text: 'Preamble one.' },
        { section: 'operative', text: 'Operative one — amended.' },
        { section: 'operative', text: 'Operative three (new).' },
      ],
    });
    expect(second.revision).toBe(first.revision + 1);
    const paper = app.positionPaper(runId, delegateId)!;
    const latest = paper.revisions[paper.revisions.length - 1]!.content;
    const allIds = [...latest.preambulatoryClauses, ...latest.operativeClauses].map((clause) => clause.id);
    expect(new Set(allIds).size).toBe(allIds.length);
    // Revision 2 = the FULL replacement: clause two amended, three new,
    // clause one retained with the SAME id (matched by text, not regenerated).
    const operativeTexts = latest.operativeClauses.map((clause) => clause.text);
    expect(operativeTexts).toEqual(['Operative one — amended.', 'Operative three (new).']);
    // The amended clause keeps its FIRST-revision id (matched positionally as
    // an edit, never regenerated).
    const firstRevision = paper.revisions.find((item) => item.revision === 1)!.content;
    expect(latest.operativeClauses[0]!.id).toBe(firstRevision.operativeClauses[0]!.id);
    expect(latest.preambulatoryClauses.map((clause) => clause.text)).toEqual(['Preamble one.']);
    expect(latest.preambulatoryClauses[0]!.id).toBe(firstRevision.preambulatoryClauses[0]!.id);
    // No stale text from the first revision survives.
    expect(operativeTexts.includes('Operative one.')).toBe(false);
    expect(operativeTexts.includes('Operative two.')).toBe(false);
    store.close();
  });

  it('a third revision that REORDERS keeps ids stable and applies the new order', async () => {
    const { store, app, runId, delegateId } = await freshRun('pos-reorder');
    app.revisePositionPaper(runId, delegateId, {
      title: 'T',
      topic: 't',
      clauses: [
        { section: 'operative', text: 'First.' },
        { section: 'operative', text: 'Second.' },
      ],
    });
    app.revisePositionPaper(runId, delegateId, {
      title: 'T',
      topic: 't',
      clauses: [
        { section: 'operative', text: 'Second.' },
        { section: 'operative', text: 'First.' },
      ],
    });
    const paper = app.positionPaper(runId, delegateId)!;
    const latest = paper.revisions[paper.revisions.length - 1]!.content;
    expect(latest.operativeClauses.map((clause) => clause.text)).toEqual(['Second.', 'First.']);
    const ids = latest.operativeClauses.map((clause) => clause.id);
    expect(new Set(ids).size).toBe(2);
    // A reorder NEVER regenerates ids: both clauses keep their first-
    // revision ids; only move_clause ops were emitted.
    const firstRevision = paper.revisions.find((item) => item.revision === 1)!.content;
    expect(new Set(ids)).toEqual(new Set(firstRevision.operativeClauses.map((clause) => clause.id)));
    store.close();
  });

  it('§corrective S8: topic is editable; identical replacements are true no-ops', async () => {
    const { store, app, runId, delegateId } = await freshRun('pos-s8');
    const first = app.revisePositionPaper(runId, delegateId, {
      title: 'T', topic: 'First topic',
      clauses: [{ section: 'operative', text: 'Only clause.' }],
    });
    expect(first.changed).toBe(true);
    // Topic-only change persists via the canonical set_topic operation.
    const topicChange = app.revisePositionPaper(runId, delegateId, {
      title: 'T', topic: 'Second topic',
      clauses: [{ section: 'operative', text: 'Only clause.' }],
    });
    expect(topicChange.revision).toBe(first.revision + 1);
    expect(topicChange.changed).toBe(true);
    let paper = app.positionPaper(runId, delegateId)!;
    let latest = paper.revisions[paper.revisions.length - 1]!.content;
    expect(latest.topic).toBe('Second topic');
    expect(latest.title).toBe('T');
    // Exact same replacement → changed=false, revision UNCHANGED, and no
    // staged operation rows or revision rows are produced.
    const beforeRows = store.db.prepare('SELECT COUNT(*) AS n FROM committee_document_operations').get() as { n: number };
    const noOp = app.revisePositionPaper(runId, delegateId, {
      title: 'T', topic: 'Second topic',
      clauses: [{ section: 'operative', text: 'Only clause.' }],
    });
    expect(noOp.changed).toBe(false);
    expect(noOp.revision).toBe(topicChange.revision);
    paper = app.positionPaper(runId, delegateId)!;
    expect(paper.revisions[paper.revisions.length - 1]!.revision).toBe(topicChange.revision); // no phantom revision
    const afterRows = store.db.prepare('SELECT COUNT(*) AS n FROM committee_document_operations').get() as { n: number };
    expect(afterRows.n).toBe(beforeRows.n); // no staged operation rows
    // A response revision always equals the persisted head.
    expect(topicChange.revision).toBe(paper.revisions[paper.revisions.length - 1]!.revision);
    store.close();
  });

  it('§corrective S8: an explicit empty clause list clears the paper', async () => {
    const { store, app, runId, delegateId } = await freshRun('pos-clear');
    const first = app.revisePositionPaper(runId, delegateId, {
      title: 'T', topic: 't',
      clauses: [{ section: 'operative', text: 'Clause one.' }],
    });
    const cleared = app.revisePositionPaper(runId, delegateId, {
      title: 'T', topic: 't', clauses: [],
    });
    expect(cleared.changed).toBe(true);
    const paper = app.positionPaper(runId, delegateId)!;
    const latest = paper.revisions[paper.revisions.length - 1]!.content;
    expect(latest.operativeClauses).toHaveLength(0);
    expect(latest.preambulatoryClauses).toHaveLength(0);
    // The cleared revision is a real head, not the predicted one.
    expect(cleared.revision).toBe(first.revision + 1);
    expect(cleared.revision).toBe(paper.revisions[paper.revisions.length - 1]!.revision);
    store.close();
  });
});

describe('§16 fenced system commit (DOC-02)', () => {
  it('commits with the actual epoch in the attempt id and completes the lifecycle', async () => {
    const { store, app, runId } = await freshRun('fenced-ok');
    const leases = new SqliteWorkerLeaseRepository(store.db);
    executeFencedSystemCommit(store, leases, {
      runId, resolutionType: 'document.created', summary: 'document.created',
      events: [], effects: {}, now: new Date().toISOString(),
    });
    const run = app.getRun(runId);
    expect(run.stepSeq).toBe(1);
    const control = store.db.prepare('SELECT active_attempt_id, worker_owner, worker_epoch FROM run_control WHERE run_id=?').get(runId) as { active_attempt_id: string | null; worker_owner: string | null; worker_epoch: number };
    expect(control.active_attempt_id).toBeNull();
    expect(control.worker_owner).toBeNull();
    const attempt = store.db.prepare('SELECT id,status,worker_epoch,retry_ordinal FROM step_attempts WHERE run_id=?').get(runId) as { id: string; status: string; worker_epoch: number; retry_ordinal: number };
    expect(attempt.status).toBe('committed');
    // The id embeds the ACTUAL epoch the lease returned — never a hard-coded _e1_.
    expect(attempt.id).toBe(`sat_${attempt.id.split('_')[1]}_${String(1).padStart(10, '0')}_e${attempt.worker_epoch}_r1`);
    // The released lease lets a second commit proceed immediately.
    executeFencedSystemCommit(store, leases, { runId, resolutionType: 'document.operations', summary: 'document.operations', events: [], effects: {}, now: new Date().toISOString() });
    expect(app.getRun(runId).stepSeq).toBe(2);
    store.close();
  });

  it('terminalizes a failed commit and releases the lease for the next attempt', async () => {
    const { store, app, runId } = await freshRun('fenced-fail');
    const leases = new SqliteWorkerLeaseRepository(store.db);
    // A sessionUpdate for a session that does not exist makes commitStep throw.
    const effects = { sessionUpdates: [{ sessionId: 'ses_missing', stage: 'closing', remainingSeconds: 0, stateJson: '{}' }] };
    expect(() => executeFencedSystemCommit(store, leases, {
      runId, resolutionType: 'document.operations', summary: 'document.operations',
      events: [], effects: effects, now: new Date().toISOString(),
    })).toThrowError(/not open/);
    const run = app.getRun(runId);
    expect(run.stepSeq).toBe(0); // nothing committed
    const attempt = store.db.prepare('SELECT id,status,retry_ordinal,failure_json FROM step_attempts WHERE run_id=?').get(runId) as { id: string; status: string; retry_ordinal: number; failure_json: string | null };
    expect(attempt.status).toBe('failed');
    expect(attempt.failure_json).toContain('not open');
    expect(attempt.retry_ordinal).toBe(1);
    const control = store.db.prepare('SELECT worker_owner FROM run_control WHERE run_id=?').get(runId) as { worker_owner: string | null };
    expect(control.worker_owner).toBeNull();
    // The next commit is a NEW attempt with retry ordinal 2.
    executeFencedSystemCommit(store, leases, { runId, resolutionType: 'document.operations', summary: 'document.operations', events: [], effects: {}, now: new Date().toISOString() });
    const second = store.db.prepare('SELECT id,status,retry_ordinal FROM step_attempts WHERE run_id=? ORDER BY started_at DESC LIMIT 1').get(runId) as { id: string; status: string; retry_ordinal: number };
    expect(second.status).toBe('committed');
    expect(second.retry_ordinal).toBe(2);
    store.close();
  });
});

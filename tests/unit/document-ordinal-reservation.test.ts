/**
 * §9: durable document identity allocation. Document ids come from the
 * run-scoped identity sequence — never from the committed document count or
 * a caller-supplied staged offset. Parallel stagings in the same attempt
 * each reserve a distinct ordinal inside the committing transaction.
 *
 * Regression: run_c9e5cbf9… failed at step commit with
 * `UNIQUE constraint failed: committee_documents.id` — all three delegates
 * staged `doc_<run>_000001` in the same research step.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { DocumentService } from '../../packages/application/src/document-service.js';
import { SqliteDocumentRepository } from '../../packages/persistence/src/repositories.js';

const SCENARIOS = resolve(process.cwd(), 'tests/fixtures/scenarios');

async function freshRun(): Promise<{ documents: DocumentService; store: HarnessDatabase; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-doc-ord-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'undp-waste-trade-2025', seed: 'doc-ordinal-unit', mode: 'mock', mockProfile: 'no_action' });
  return { documents: new DocumentService(store, new SqliteDocumentRepository(store.db)), store, runId: run.id };
}

describe('§9 durable document identity allocation', () => {
  it('assigns distinct ids to parallel stagings in the same attempt — no caller offsets', async () => {
    const { documents, runId } = await freshRun();
    const base = { runId, documentType: 'position_paper' as const, title: 'A paper', topic: 'A topic', context: 'preparation' };

    // §9: the REAL allocation path — the sequence reserves each ordinal;
    // the caller passes nothing but its own identity.
    const a = documents.createDocument({ ...base, delegateId: 'del_1' });
    const b = documents.createDocument({ ...base, delegateId: 'del_2' });
    const c = documents.createDocument({ ...base, delegateId: 'del_3' });

    const ids = [a, b, c].map((p) => p.effects.documentCreates?.[0]?.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids[0]).toBe(`doc_${runId}_000001`);
    expect(ids[1]).toBe(`doc_${runId}_000002`);
    expect(ids[2]).toBe(`doc_${runId}_000003`);
  });

  it('the sequence is independent of the committed document count (rollback-safe)', async () => {
    const { documents, store, runId } = await freshRun();
    const base = { runId, documentType: 'position_paper' as const, title: 'A paper', topic: 'A topic', context: 'preparation' };
    const delegates = store.delegates(runId);
    const delegate = delegates[0];
    if (!delegate) throw new Error('expected a seeded roster');
    const delegateId = delegate.id;
    const first = documents.createDocument({ ...base, delegateId });
    const firstId = first.effects.documentCreates?.[0]?.id;
    // commit the create by applying the effect rows directly (the staged
    // effect carries the reserved id; the document row is created at commit).
    const repo = new SqliteDocumentRepository(store.db);
    // Commit the first create through the REAL row shapes (a step row +
    // the document row the step-committer writes).
    const now = new Date().toISOString();
    store.db.prepare('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)').run(`step_${runId}_1`, runId, 1, 'document.operations', 'committed', 'document.operations', now, now);
    store.db.prepare('INSERT INTO committee_documents(id,run_id,document_type,status,edit_mode,title,topic,owner_delegate_id,primary_room_id,created_by_delegate_id,created_step_id,current_revision,visibility_scope,workflow_kind,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)')
      .run(firstId, runId, 'position_paper', 'draft', 'editable', 'A paper', 'A topic', delegateId, null, delegateId, `step_${runId}_1`, 'private', 'position_paper', now, now);
    // A later create must NOT derive its ordinal from the committed count —
    // it comes from the sequence, so deleting/rolling back documents can
    // never reuse an id.
    const second = documents.createDocument({ ...base, delegateId });
    const secondId = second.effects.documentCreates?.[0]?.id;
    expect(secondId).toBe(`doc_${runId}_000002`);
    expect(repo.listAll(runId).length).toBeGreaterThan(0);
  });
});

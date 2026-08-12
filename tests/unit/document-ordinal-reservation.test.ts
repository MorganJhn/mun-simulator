/**
 * Ordinal reservation (§ordinal-reservation): position papers staged in the
 * SAME attempt must not collide on their count-derived ids. The committed
 * document count is unchanged until the step commits, so parallel writers
 * would otherwise all derive ordinal 1 and violate committee_documents.id.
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

async function freshRun(): Promise<{ documents: DocumentService; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-doc-ord-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'undp-waste-trade-2025', seed: 'doc-ordinal-unit', mode: 'mock', mockProfile: 'no_action' });
  return { documents: new DocumentService(store, new SqliteDocumentRepository(store.db)), runId: run.id };
}

describe('document ordinal reservation', () => {
  it('assigns distinct ids to parallel stagings in the same attempt', async () => {
    const { documents, runId } = await freshRun();
    const base = { runId, documentType: 'position_paper' as const, title: 'A paper', topic: 'A topic', context: 'preparation' };

    // Simulate three delegates staging in one attempt, one after another.
    const a = documents.createDocument({ ...base, delegateId: 'del_1', stagedOrdinalOffset: 0 });
    const b = documents.createDocument({ ...base, delegateId: 'del_2', stagedOrdinalOffset: 1 });
    const c = documents.createDocument({ ...base, delegateId: 'del_3', stagedOrdinalOffset: 2 });

    const ids = [a, b, c].map((p) => p.effects.documentCreates?.[0]?.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids[0]).toBe(`doc_${runId}_000001`);
    expect(ids[1]).toBe(`doc_${runId}_000002`);
    expect(ids[2]).toBe(`doc_${runId}_000003`);
  });
});

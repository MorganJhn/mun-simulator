/**
 * PRIV-01: document event visibility derives from the authoritative document
 * scope — never the document type — and committee/private documents never
 * leak into public streams, the committee public-record projection, or
 * public exports.
 *
 * Regression guard for the audit finding "settleAndStageDocumentOperations emits ALL
 * document events with visibility 'public' regardless of scope".
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import type { RunView } from '../../packages/contracts/src/index.js';
import type { CommitEffects, ProposedTraceEvent } from '../../packages/domain/src/resolution-outcome.js';
import { documentEventVisibility, delegateCanViewDocument, delegateCanDiscoverRoom } from '../../packages/application/src/visibility-policy.js';

interface Fixture {
  store: HarnessDatabase;
  app: HarnessApplication;
  run: RunView;
  root: string;
}

async function setup(seed: string): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'mun-priv01-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, run, root };
}

const now = (): string => new Date().toISOString();

/** Fenced direct commit mirroring a phase handler at settlement time. */
function commitDirect(store: HarnessDatabase, runId: string, type: string, summary: string, events: ProposedTraceEvent[], effects: CommitEffects): { stepId: string; stepSeq: number } {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: now() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, run.phase, type, 'running', owner, acquired.epoch, 0, null, now(), null, null);
    store.setActiveAttempt(runId, attemptId, owner);
    return store.commitStep(runId, type, summary, { phase: run.phase, state: store.state(runId), events, effects, attempt: { id: attemptId } });
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
}

describe('PRIV-01: document event visibility follows scope, not type', () => {
  it('commits working-paper events off the public stream (committee scope)', async () => {
    const { store, app, run } = await setup('priv01-wp');
    const delegate = store.delegates(run.id)[0]!;
    const doc = app.documents.createDocument({ runId: run.id, delegateId: delegate.id, documentType: 'working_paper', title: 'Joint transparency paper', topic: 'Transparency', context: 'preparation' });
    expect(doc.events[0]!.visibility).toBe('delegate_private');
    commitDirect(store, run.id, 'document.created', 'document.created', doc.events, doc.effects);

    const proposal = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId: doc.effects.documentCreates![0]!.id,
      opportunityId: 'opp_1', rationale: 'Draft clause', context: 'preparation',
      operations: [{ type: 'add_clause', clauseId: 'c1', section: 'operative', afterClauseId: null, text: 'Calls for transparency.' }],
    });
    for (const event of proposal.events) expect(event.visibility).toBe('delegate_private');
    commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', proposal.events, proposal.effects);

    const publicEvents = store.events(run.id, 'public');
    expect(publicEvents.some((event: { type: string }) => event.type.startsWith('document.'))).toBe(false);
    const allEvents = store.events(run.id);
    expect(allEvents.filter((event: { type: string }) => event.type.startsWith('document.'))).toHaveLength(3); // created + proposed + accepted
    store.close();
  });

  it('keeps position-paper events delegate_private with owner actor', async () => {
    const { store, app, run } = await setup('priv01-pp');
    const delegate = store.delegates(run.id)[0]!;
    const doc = app.documents.createDocument({ runId: run.id, delegateId: delegate.id, documentType: 'position_paper', title: 'Position of China', topic: 'Nuclear non-proliferation', context: 'preparation' });
    expect(doc.events[0]!.visibility).toBe('delegate_private');
    expect(doc.events[0]!.actorId).toBe(delegate.id);
    commitDirect(store, run.id, 'document.created', 'document.created', doc.events, doc.effects);
    const publicEvents = store.events(run.id, 'public');
    expect(publicEvents.some((event: { type: string }) => event.type === 'document.created')).toBe(false);
    const created = store.events(run.id).find((event: { type: string }) => event.type === 'document.created');
    expect(created?.payload).toMatchObject({ documentId: doc.effects.documentCreates![0]!.id });
    store.close();
  });

  it('keeps draft-resolution events public (public scope)', async () => {
    const { store, app, run } = await setup('priv01-dr');
    const delegate = store.delegates(run.id)[0]!;
    const doc = app.documents.createDocument({ runId: run.id, delegateId: delegate.id, documentType: 'draft_resolution', title: 'Resolution on verification', topic: 'Verification', context: 'preparation' });
    expect(doc.events[0]!.visibility).toBe('public');
    commitDirect(store, run.id, 'document.created', 'document.created', doc.events, doc.effects);
    const publicEvents = store.events(run.id, 'public');
    expect(publicEvents.some((event: { type: string }) => event.type === 'document.created')).toBe(true);
    expect(publicEvents[0]!.content).toContain('Resolution on verification');
    store.close();
  });

  it('a mixed run exposes only public-scope document events publicly', async () => {
    const { store, app, run } = await setup('priv01-mixed');
    const delegate = store.delegates(run.id)[0]!;
    for (const [documentType, title] of [['working_paper', 'W'], ['position_paper', 'P'], ['draft_resolution', 'D']] as const) {
      const doc = app.documents.createDocument({ runId: run.id, delegateId: delegate.id, documentType, title, topic: title, context: 'preparation' });
      commitDirect(store, run.id, 'document.created', 'document.created', doc.events, doc.effects);
    }
    const publicEvents = store.events(run.id, 'public');
    const docEvents = publicEvents.filter((event: { type: string }) => event.type.startsWith('document.'));
    expect(docEvents.map((event: { type: string }) => event.type)).toEqual(['document.created']);
    // The single public event references the draft resolution only.
    expect((docEvents[0]!.payload as { documentType: string }).documentType).toBe('draft_resolution');
    store.close();
  });
});

describe('PRIV-01: read surfaces honor the scope matrix', () => {
  it('the committee public-record projection exposes only public-scope documents; a roster delegate sees committee; owner sees private', async () => {
    const { store, app, run } = await setup('priv01-reads');
    const delegates = store.delegates(run.id);
    const owner = delegates[0]!;
    const other = delegates[1]!;
    const docs = [
      ['working_paper', 'Joint paper', owner.id],
      ['position_paper', 'Position', owner.id],
      ['draft_resolution', 'Resolution', owner.id],
    ] as const;
    for (const [documentType, title, delegateId] of docs) {
      const doc = app.documents.createDocument({ runId: run.id, delegateId, documentType, title, topic: title, context: 'preparation' });
      commitDirect(store, run.id, 'document.created', 'document.created', doc.events, doc.effects);
    }
    // Committee public-record projection: only the public-scope resolution.
    const committeeRecord = app.listDocuments(run.id, 'committee_public_record');
    expect(committeeRecord.map((document) => document.documentType)).toEqual(['draft_resolution']);
    // Roster delegate: committee + public, not another delegate's private paper.
    const otherView = app.documents.listVisible(run.id, other.id, false);
    expect(otherView.map((document) => document.documentType).sort()).toEqual(['draft_resolution', 'working_paper']);
    // Owner: everything.
    const ownerView = app.documents.listVisible(run.id, owner.id, false);
    expect(ownerView).toHaveLength(3);
    // Operator: everything.
    expect(app.documents.listVisible(run.id, null, true)).toHaveLength(3);
    store.close();
  });

  it('getDocument refuses committee and private documents to non-operator views', async () => {
    const { store, app, run } = await setup('priv01-getdoc');
    const delegate = store.delegates(run.id)[0]!;
    const doc = app.documents.createDocument({ runId: run.id, delegateId: delegate.id, documentType: 'working_paper', title: 'Internal', topic: 'Internal', context: 'preparation' });
    commitDirect(store, run.id, 'document.created', 'document.created', doc.events, doc.effects);
    const documentId = doc.effects.documentCreates![0]!.id;
    expect(() => app.getDocument(run.id, documentId, 'committee_public_record')).toThrow('not public');
    const viaOperator = app.getDocument(run.id, documentId, 'operator_audit');
    expect(viaOperator?.documentType).toBe('working_paper');
    expect(viaOperator?.visibilityScope).toBe('committee');
    store.close();
  });
});

describe('PRIV-01: public export carries no committee/private document events', () => {
  it('excludes committee and private document events from the public trace', async () => {
    const { store, app, run } = await setup('priv01-export');
    const delegate = store.delegates(run.id)[0]!;
    const ids: string[] = [];
    for (const [documentType, title] of [['working_paper', 'WP'], ['position_paper', 'PP'], ['draft_resolution', 'DR']] as const) {
      const doc = app.documents.createDocument({ runId: run.id, delegateId: delegate.id, documentType, title, topic: title, context: 'preparation' });
      commitDirect(store, run.id, 'document.created', 'document.created', doc.events, doc.effects);
      ids.push(doc.effects.documentCreates![0]!.id);
    }
    const root = mkdtempSync(join(tmpdir(), 'priv01-export-'));
    try {
      const pub = app.createExports(run.id, join(root, 'exports'), 'public');
      const walk = (dir: string): string[] => {
        const out: string[] = [];
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry);
          if (statSync(full).isDirectory()) out.push(...walk(full));
          else out.push(readFileSync(full, 'utf8'));
        }
        return out;
      };
      const publicText = walk(pub.directory).join('\n');
      // §12.4: committee/private document identities never appear publicly;
      // the public-scope resolution is a public committee fact.
      expect(publicText).not.toContain(ids[0]);
      expect(publicText).not.toContain(ids[1]);
      expect(publicText).toContain(ids[2]);
      const trace = walk(pub.directory).join('\n').split('\n').filter((line) => line.includes('"record_type":"event"'));
      for (const line of trace) {
        const record = JSON.parse(line) as { data: { visibility: string; type: string } };
        expect(record.data.visibility).toBe('public');
        expect(record.data.type).toBe('document.created');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    store.close();
  });
});

describe('PRIV-01: central visibility policy answers (assert-level properties)', () => {
  it('documentEventVisibility: public scope stays public; committee/private go delegate_private', () => {
    for (const scope of ['committee', 'private'] as const) {
      expect(documentEventVisibility({ visibilityScope: scope, ownerDelegateId: 'd1', createdByDelegateId: 'd1' }, 'd1')).toBe('delegate_private');
    }
    expect(documentEventVisibility({ visibilityScope: 'public', ownerDelegateId: null, createdByDelegateId: 'd1' }, 'd1')).toBe('public');
  });

  it('delegateCanViewDocument: committee is participants+operator, never an anonymous caller', () => {
    const committee = { visibilityScope: 'committee' as const, ownerDelegateId: 'd1', createdByDelegateId: 'd1' };
    expect(delegateCanViewDocument(committee, 'd2')).toBe(true); // any roster delegate
    expect(delegateCanViewDocument(committee, null)).toBe(false); // anonymous (no delegate principal)
    const priv = { visibilityScope: 'private' as const, ownerDelegateId: 'd1', createdByDelegateId: 'd1' };
    expect(delegateCanViewDocument(priv, 'd1')).toBe(true);
    expect(delegateCanViewDocument(priv, 'd2')).toBe(false);
    expect(delegateCanViewDocument(priv, null)).toBe(false);
    expect(delegateCanViewDocument({ visibilityScope: 'public' as const, ownerDelegateId: null, createdByDelegateId: null }, null)).toBe(true);
  });

  it('delegateCanDiscoverRoom: invite-only rooms are member/creator-only', () => {
    expect(delegateCanDiscoverRoom({ access: 'open' }, 'anyone')).toBe(true);
    expect(delegateCanDiscoverRoom({ access: 'invite_only', memberDelegateIds: ['a'], creatorDelegateId: 'c' }, 'a')).toBe(true);
    expect(delegateCanDiscoverRoom({ access: 'invite_only', memberDelegateIds: ['a'], creatorDelegateId: 'c' }, 'c')).toBe(true);
    expect(delegateCanDiscoverRoom({ access: 'invite_only', memberDelegateIds: ['a'], creatorDelegateId: 'c' }, 'b')).toBe(false);
  });
});

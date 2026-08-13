/**
 * Phase 3 unit suite: the document substrate.
 *
 * - structured clause validation;
 * - operation validation;
 * - nonconflicting merge;
 * - edit/edit and delete/edit conflicts;
 * - stable insertion ordering;
 * - comments do not conflict;
 * - duplicate suppression;
 * - conflict-cycle terminal rule;
 * - phase-lock mapping;
 * - position-paper role prohibition;
 * - transport schema (TypeBox) round-trip.
 */
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { DocumentOperationBatchSchema, DocumentOperationSchema } from '../../packages/contracts/src/index.js';
import { canTransitionStatus, editModeFor, validateRoleChange, type CommitteeDocumentView, type ResolutionDocumentContent } from '../../packages/domain/src/documents.js';
import { DEFAULT_CONFLICT_POLICY, operationHash, operationTarget, validateDocumentOperation, type DocumentConflict, type DocumentOperation, type DocumentOperationBatch } from '../../packages/domain/src/document-operations.js';
import { settleDocumentOperations } from '../../packages/application/src/document-settlement.js';

function content(): ResolutionDocumentContent {
  return {
    title: 'Working paper on transparency',
    topic: 'Transparency and verification',
    preambulatoryClauses: [
      { id: 'p1', kind: 'preambulatory', orderKey: '0001', text: 'Recalling prior commitments', revision: 1, subclauses: [] },
    ],
    operativeClauses: [
      { id: 'c1', kind: 'operative', orderKey: '0001', text: 'Calls upon member states to share data.', revision: 2, subclauses: [] },
      { id: 'c2', kind: 'operative', orderKey: '0002', text: 'Requests further consultations.', revision: 1, subclauses: [{ id: 's1', orderKey: '0002.1', text: 'Within the First Committee.', revision: 1 }] },
    ],
  };
}

function documentView(overrides: Partial<CommitteeDocumentView> = {}): CommitteeDocumentView {
  return {
    id: 'doc_run_000001',
    runId: 'run_test',
    documentType: 'working_paper',
    status: 'active',
    editMode: 'editable',
    ownerDelegateId: 'del_1',
    primaryRoomId: null,
    currentRevision: 3,
    submittedRevision: null,
    submittedContentHash: null,
    createdByDelegateId: 'del_1',
    createdStepSeq: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    visibilityScope: 'committee',
    workflowKind: 'standard',
    rejectionCode: null,
    rejectionSummary: null,
    assignedSymbol: null,
    submittedStepId: null,
    reviewedStepId: null,
    approvedStepId: null,
    ...overrides,
  };
}

function batch(id: string, operations: DocumentOperation[], expectedDocumentRevision = 3): DocumentOperationBatch {
  return {
    id,
    opportunityId: `opp_${id}`,
    documentId: 'doc_run_000001',
    primaryRoomId: null,
    delegateId: 'del_1',
    expectedDocumentRevision,
    operations,
    rationale: `Rationale for ${id}`,
    canonicalHash: `hash_${id}`,
  };
}

function settle(batches: DocumentOperationBatch[], overrides: { existingConflicts?: DocumentConflict[]; resolvedDuplicateHashes?: Set<string>; document?: CommitteeDocumentView; content?: ResolutionDocumentContent } = {}) {
  return settleDocumentOperations({
    document: overrides.document ?? documentView(),
    branchId: 'branch_test',
    content: overrides.content ?? content(),
    batches,
    existingConflicts: overrides.existingConflicts ?? [],
    ...(overrides.resolvedDuplicateHashes === undefined ? {} : { resolvedDuplicateHashes: overrides.resolvedDuplicateHashes }),
  });
}

const addClause = (clauseId: string, afterClauseId: string | null, text = `New clause ${clauseId}`): DocumentOperation => ({ type: 'add_clause', clauseId, section: 'operative', afterClauseId, text });
const editClause = (clauseId: string, text: string, expectedClauseRevision = 2): DocumentOperation => ({ type: 'edit_clause', clauseId, expectedClauseRevision, text });
const deleteClause = (clauseId: string, expectedClauseRevision = 2): DocumentOperation => ({ type: 'delete_clause', clauseId, expectedClauseRevision });

describe('structured clause validation', () => {
  it('rejects edits of missing clauses', () => {
    const result = validateDocumentOperation(documentView(), content(), editClause('nope', 'text'));
    expect(result).toMatchObject({ ok: false, code: 'clause_not_found' });
  });
  it('rejects stale clause revisions', () => {
    const result = validateDocumentOperation(documentView(), content(), editClause('c1', 'text', 1));
    expect(result).toMatchObject({ ok: false, code: 'revision_conflict' });
  });
  it('rejects duplicate clause ids', () => {
    const result = validateDocumentOperation(documentView(), content(), addClause('c1', null));
    expect(result).toMatchObject({ ok: false, code: 'clause_already_exists' });
  });
  it('rejects empty clause text', () => {
    const result = validateDocumentOperation(documentView(), content(), addClause('c9', null, '   '));
    expect(result).toMatchObject({ ok: false, code: 'invalid_operation' });
  });
});

describe('operation validation', () => {
  it('accepts every operation kind against a valid target', () => {
    const operations: DocumentOperation[] = [
      { type: 'set_title', expectedDocumentRevision: 3, title: 'A new title' },
      addClause('c9', 'c2'),
      editClause('c1', 'Updated text'),
      deleteClause('p1', 1),
      { type: 'move_clause', clauseId: 'c2', afterClauseId: 'c1' },
      { type: 'add_subclause', clauseId: 'c2', subclauseId: 's2', afterSubclauseId: 's1', text: 'A new subclause' },
      { type: 'edit_subclause', clauseId: 'c2', subclauseId: 's1', expectedSubclauseRevision: 1, text: 'Updated subclause' },
      { type: 'delete_subclause', clauseId: 'c2', subclauseId: 's1', expectedSubclauseRevision: 1 },
      { type: 'comment', targetId: 'c1', text: 'Consider rewording.' },
    ];
    for (const operation of operations) {
      expect(validateDocumentOperation(documentView(), content(), operation)).toEqual({ ok: true });
    }
  });
  it('rejects stale document revisions on set_title', () => {
    const result = validateDocumentOperation(documentView(), content(), { type: 'set_title', expectedDocumentRevision: 2, title: 'Stale' });
    expect(result).toMatchObject({ ok: false, code: 'revision_conflict' });
  });
  it('rejects cross-section move anchors', () => {
    const result = validateDocumentOperation(documentView(), content(), { type: 'move_clause', clauseId: 'c2', afterClauseId: 'p1' });
    expect(result).toMatchObject({ ok: false, code: 'invalid_operation' });
  });
  it('rejects missing subclause anchors', () => {
    const result = validateDocumentOperation(documentView(), content(), { type: 'add_subclause', clauseId: 'c2', subclauseId: 's2', afterSubclauseId: 'missing', text: 'x' });
    expect(result).toMatchObject({ ok: false, code: 'anchor_not_found' });
  });
});

describe('deterministic settlement', () => {
  it('merges nonconflicting multi-writer changes into one revision', () => {
    const result = settle([
      batch('dbat_1', [editClause('c1', 'Data sharing is encouraged.')]),
      batch('dbat_2', [addClause('c9', 'c2')]),
    ]);
    expect(result.accepted).toHaveLength(2);
    expect(result.rejected).toHaveLength(0);
    expect(result.conflicts).toHaveLength(0);
    expect(result.createsRevision).toBe(true);
    const c1 = result.nextContent.operativeClauses.find((clause) => clause.id === 'c1')!;
    expect(c1.text).toBe('Data sharing is encouraged.');
    expect(c1.revision).toBe(3);
    expect(result.nextContent.operativeClauses.map((clause) => clause.id)).toEqual(['c1', 'c2', 'c9']);
    expect(result.applied.map((item) => item.committedRevision)).toEqual([3, 1]);
  });
  it('rejects whole batches on a stale base revision', () => {
    const result = settle([batch('dbat_stale', [editClause('c1', 'x')], 2)]);
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toMatchObject([{ code: 'revision_conflict' }]);
    expect(result.createsRevision).toBe(false);
  });
});

describe('conflicts', () => {
  it('opens a conflict for edit/edit on the same clause', () => {
    const result = settle([
      batch('dbat_1', [editClause('c1', 'Variant one.')]),
      batch('dbat_2', [editClause('c1', 'Variant two.')]),
    ]);
    expect(result.accepted).toHaveLength(0);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatchObject({ targetId: 'c1', baseDocumentRevision: 3, cycle: 1, maxCycles: 2, status: 'open', resolution: null });
    expect(result.conflicts[0]!.competingOperationIds).toEqual(['dbat_1_op001', 'dbat_2_op001']);
    expect(result.createsRevision).toBe(false);
  });
  it('opens a conflict for delete/edit on the same clause', () => {
    const result = settle([
      batch('dbat_1', [deleteClause('c1')]),
      batch('dbat_2', [editClause('c1', 'Keep me.')]),
    ]);
    expect(result.conflicts).toHaveLength(1);
    expect(result.accepted).toHaveLength(0);
  });
  it('treats materially identical claims as compatible (guards differ)', () => {
    const result = settle([
      batch('dbat_1', [editClause('c1', 'Same text.', 2)]),
      batch('dbat_2', [editClause('c1', 'Same text.', 2)]),
    ]);
    expect(result.conflicts).toHaveLength(0);
    expect(result.accepted).toHaveLength(1);
    expect(result.nextContent.operativeClauses.find((clause) => clause.id === 'c1')!.revision).toBe(3);
  });
  it('applies the conflict-cycle terminal rule: cycle 2 opens, cycle 3 closes unchanged', () => {
    const first = settle([
      batch('dbat_1', [editClause('c1', 'Variant one.')]),
      batch('dbat_2', [editClause('c1', 'Variant two.')]),
    ]);
    const open = first.conflicts;
    const second = settle(
      [
        batch('dbat_3', [editClause('c1', 'Variant three.')]),
        batch('dbat_4', [editClause('c1', 'Variant four.')]),
      ],
      { existingConflicts: open },
    );
    expect(second.conflicts).toHaveLength(1);
    expect(second.conflicts[0]!.cycle).toBe(2);
    // Past the budget (maxCyclesPerTarget=2): the third round rejects the
    // claims and closes every open conflict without change.
    const third = settle(
      [
        batch('dbat_5', [editClause('c1', 'Variant five.')]),
        batch('dbat_6', [editClause('c1', 'Variant six.')]),
      ],
      { existingConflicts: [...open, ...second.conflicts] },
    );
    expect(third.accepted).toHaveLength(0);
    expect(third.rejected).toHaveLength(2);
    expect(third.rejected.every((item) => item.code === 'conflict_cycle_limit')).toBe(true);
    expect(third.conflictChanges).toHaveLength(2);
    expect(third.conflictChanges.every((item) => item.status === 'closed_without_change' && item.resolution?.type === 'retain_existing_text')).toBe(true);
  });
  it('keeps comments out of the conflict model', () => {
    const result = settle([
      batch('dbat_1', [{ type: 'comment', targetId: 'c1', text: 'Please reword.' }]),
      batch('dbat_2', [{ type: 'comment', targetId: 'c1', text: 'Agreed.' }]),
    ]);
    expect(result.accepted).toHaveLength(2);
    expect(result.conflicts).toHaveLength(0);
    expect(result.createsRevision).toBe(false);
  });
});

describe('stable insertion ordering', () => {
  it('inserts two clauses after the same anchor deterministically', () => {
    const first = settle([batch('dbat_1', [addClause('x1', 'c2'), addClause('x2', 'c2')])]);
    const second = settle([batch('dbat_1', [addClause('x2', 'c2'), addClause('x1', 'c2')])]);
    const ids = (result: typeof first) => result.nextContent.operativeClauses.map((clause) => clause.id);
    // Same anchor → clause-id order, independent of submission order.
    expect(ids(first)).toEqual(ids(second));
    expect(ids(first)).toEqual(['c1', 'c2', 'x1', 'x2']);
    // Anchored adds get child orderKeys under the anchor.
    expect(first.nextContent.operativeClauses.find((clause) => clause.id === 'x1')!.orderKey).toBe('0002.1');
    expect(first.nextContent.operativeClauses.find((clause) => clause.id === 'x2')!.orderKey).toBe('0002.2');
  });
  it('chains a later batch onto a clause committed by an earlier revision', () => {
    // Validation is against the settlement's base content, so a batch can
    // only anchor onto clauses that exist at settlement time: the first
    // revision adds x1, the next settlement adds x2 after x1.
    const first = settle([batch('dbat_a', [addClause('x1', 'c2')])]);
    const second = settle(
      [batch('dbat_b', [addClause('x2', 'x1')], 4)],
      { document: documentView({ currentRevision: 4 }), content: first.nextContent },
    );
    expect(second.rejected).toHaveLength(0);
    expect(second.nextContent.operativeClauses.map((clause) => clause.id)).toEqual(['c1', 'c2', 'x1', 'x2']);
  });
});

describe('duplicate suppression', () => {
  it('rejects a batch whose proposal hash already resolved for the delegate', () => {
    const operation = editClause('c1', 'Same proposal.');
    const hash = operationHash({ documentId: 'doc_run_000001', targetId: operationTarget(operation), operation });
    const result = settle([batch('dbat_dup', [operation])], { resolvedDuplicateHashes: new Set([hash]) });
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toMatchObject([{ code: 'duplicate_resolved_proposal' }]);
    expect(result.createsRevision).toBe(false);
  });
  it('a changed proposal is not suppressed', () => {
    const operation = editClause('c1', 'Changed proposal.');
    const result = settle([batch('dbat_ok', [operation])], { resolvedDuplicateHashes: new Set(['unrelated-hash']) });
    expect(result.accepted).toHaveLength(1);
  });
});

describe('phase-lock mapping', () => {
  it('maps contexts to edit modes authoritatively', () => {
    const approved = { documentType: 'draft_resolution' as const, status: 'approved' as const };
    expect(editModeFor({ document: approved, context: 'unmoderated_caucus', finalCycle: false, isSponsor: true })).toBe('frozen');
    expect(editModeFor({ document: { documentType: 'working_paper', status: 'submitted' }, context: 'unmoderated_caucus', finalCycle: false, isSponsor: true })).toBe('read_only');
    expect(editModeFor({ document: { documentType: 'working_paper', status: 'active' }, context: 'document_consolidation', finalCycle: false, isSponsor: true })).toBe('editable');
    expect(editModeFor({ document: { documentType: 'working_paper', status: 'active' }, context: 'document_consolidation', finalCycle: false, isSponsor: false })).toBe('comments_only');
    expect(editModeFor({ document: { documentType: 'working_paper', status: 'active' }, context: 'unmoderated_caucus', finalCycle: true, isSponsor: false })).toBe('comments_only');
    expect(editModeFor({ document: { documentType: 'working_paper', status: 'active' }, context: 'unmoderated_caucus', finalCycle: true, isSponsor: true })).toBe('editable');
    expect(editModeFor({ document: { documentType: 'position_paper', status: 'draft' }, context: 'preparation', finalCycle: false, isSponsor: false })).toBe('editable');
    expect(editModeFor({ document: { documentType: 'working_paper', status: 'active' }, context: 'motion_window', finalCycle: false, isSponsor: false })).toBe('comments_only');
  });
});

describe('status transitions', () => {
  it('submissions and approvals are one-way; revisable rejections reopen', () => {
    expect(canTransitionStatus('active', 'submitted')).toBe(true);
    expect(canTransitionStatus('submitted', 'approved')).toBe(true);
    expect(canTransitionStatus('submitted', 'rejected')).toBe(true);
    expect(canTransitionStatus('submitted', 'active')).toBe(true); // revisable
    expect(canTransitionStatus('approved', 'active')).toBe(false);
    expect(canTransitionStatus('approved', 'superseded')).toBe(true);
    expect(canTransitionStatus('rejected', 'active')).toBe(true);
    expect(canTransitionStatus('withdrawn', 'active')).toBe(false);
  });
});

describe('position-paper role prohibition', () => {
  it('rejects sponsors and signatories on position papers', () => {
    expect(validateRoleChange({ documentType: 'position_paper', role: 'sponsor', action: 'add' })).toMatchObject({ ok: false, code: 'position_paper_roles_prohibited' });
    expect(validateRoleChange({ documentType: 'position_paper', role: 'signatory', action: 'add' })).toMatchObject({ ok: false, code: 'position_paper_roles_prohibited' });
    expect(validateRoleChange({ documentType: 'position_paper', role: 'sponsor', action: 'remove' })).toMatchObject({ ok: false, code: 'position_paper_roles_prohibited' });
  });
  it('allows sponsors and signatories on working papers and draft resolutions', () => {
    expect(validateRoleChange({ documentType: 'working_paper', role: 'sponsor', action: 'add' })).toEqual({ ok: true });
    expect(validateRoleChange({ documentType: 'draft_resolution', role: 'signatory', action: 'remove' })).toEqual({ ok: true });
  });
});

describe('transport schemas', () => {
  it('accepts every operation variant and rejects malformed ones', () => {
    const valid: unknown[] = [
      { type: 'set_title', expected_document_revision: 3, title: 'T' },
      { type: 'add_clause', clause_id: 'c9', section: 'operative', after_clause_id: null, text: 'x' },
      { type: 'edit_clause', clause_id: 'c1', expected_clause_revision: 2, text: 'x' },
      { type: 'delete_clause', clause_id: 'c1', expected_clause_revision: 2 },
      { type: 'move_clause', clause_id: 'c2', after_clause_id: 'c1' },
      { type: 'add_subclause', clause_id: 'c2', subclause_id: 's2', after_subclause_id: null, text: 'x' },
      { type: 'edit_subclause', clause_id: 'c2', subclause_id: 's1', expected_subclause_revision: 1, text: 'x' },
      { type: 'delete_subclause', clause_id: 'c2', subclause_id: 's1', expected_subclause_revision: 1 },
      { type: 'comment', target_id: 'c1', text: 'x' },
    ];
    for (const operation of valid) expect(Value.Check(DocumentOperationSchema, operation)).toBe(true);
    expect(Value.Check(DocumentOperationSchema, { type: 'add_clause', clause_id: 'c9' })).toBe(false);
    expect(Value.Check(DocumentOperationSchema, { type: 'edit_clause', clause_id: 'c1', expected_clause_revision: 2, text: '' })).toBe(false);
  });
  it('accepts the batch schema and enforces operation bounds', () => {
    const batchPayload = {
      opportunity_id: 'opp_1',
      document_id: 'doc_1',
      expected_document_revision: 3,
      operations: [
        { type: 'set_title', expected_document_revision: 3, title: 'T' },
        { type: 'comment', target_id: 'c1', text: 'x' },
      ],
      rationale: 'Because.',
    };
    expect(Value.Check(DocumentOperationBatchSchema, batchPayload)).toBe(true);
    expect(Value.Check(DocumentOperationBatchSchema, { ...batchPayload, operations: [] })).toBe(false);
    expect(Value.Check(DocumentOperationBatchSchema, { ...batchPayload, operations: [batchPayload.operations[0]!, batchPayload.operations[0]!, batchPayload.operations[0]!, batchPayload.operations[0]!, batchPayload.operations[0]!, batchPayload.operations[0]!] })).toBe(false);
    expect(Value.Check(DocumentOperationBatchSchema, { ...batchPayload, rationale: '' })).toBe(false);
  });
});

describe('default conflict policy', () => {
  it('is bounded and retains existing text on ties', () => {
    expect(DEFAULT_CONFLICT_POLICY).toMatchObject({ maxCyclesPerTarget: 2, authority: 'sponsor_majority', tiePolicy: 'retain_existing_text', unresolvedAtDeadline: 'retain_existing_text' });
  });
});

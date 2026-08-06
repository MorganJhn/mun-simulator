/**
 * Document operation settlement (§ Phase 3).
 *
 * Deterministic, pure, and I/O-free: competing operation batches against the
 * same expected document revision are validated, merged when nonconflicting,
 * and turned into conflict records when they collide. The settlement output
 * drives the commit effects; no provider or database call happens here.
 */
import { applyOperations, canonicalEqual, compareDocumentBatches, conflictIdFor, operationHash, operationTarget, operationsAreCompatible, sortCompatible, validateDocumentOperation, type AppliedOperation, type DocumentConflict, type DocumentOperation, type DocumentOperationBatch, type DocumentPolicy, type RejectedDocumentOperation } from '../../domain/src/document-operations.js';
import { DEFAULT_DOCUMENT_POLICY } from '../../domain/src/document-operations.js';
import type { CommitteeDocumentView, ResolutionDocumentContent } from '../../domain/src/documents.js';
import type { PendingDocumentConflictChange } from '../../domain/src/resolution-outcome.js';

export interface DocumentSettlement {
  accepted: DocumentOperation[];
  rejected: RejectedDocumentOperation[];
  /** Newly opened conflicts (also present in conflictChanges). */
  conflicts: DocumentConflict[];
  /** Open/close conflict rows to persist (new + cycle-terminal closures). */
  conflictChanges: PendingDocumentConflictChange[];
  nextContent: ResolutionDocumentContent;
  createsRevision: boolean;
  applied: AppliedOperation[];
}

export interface SettleDocumentOperationsInput {
  document: CommitteeDocumentView;
  content: ResolutionDocumentContent;
  batches: DocumentOperationBatch[];
  existingConflicts: DocumentConflict[];
  policy?: DocumentPolicy;
  /** Resolved-duplicate proposal hashes (document+target+normalized op) that
   * already committed for this delegate at this base revision. */
  resolvedDuplicateHashes?: Set<string>;
}

interface Claim {
  batch: DocumentOperationBatch;
  operation: DocumentOperation;
  index: number;
}

/** Deterministic operation identity within a batch (used in conflicts). */
export function operationIdFor(batchId: string, index: number): string {
  return `${batchId}_op${String(index + 1).padStart(3, '0')}`;
}

/** § Phase 3: settle batches into accepted/rejected operations, conflicts,
 * and the next revision's content. */
export function settleDocumentOperations(input: SettleDocumentOperationsInput): DocumentSettlement {
  const policy = input.policy ?? DEFAULT_DOCUMENT_POLICY;
  const resolvedDuplicateHashes = input.resolvedDuplicateHashes ?? new Set<string>();
  const sorted = [...input.batches].sort(compareDocumentBatches);

  const accepted: DocumentOperation[] = [];
  const rejected: RejectedDocumentOperation[] = [];
  const conflicts: DocumentConflict[] = [];
  const conflictChanges: PendingDocumentConflictChange[] = [];
  const targetClaims = new Map<string, Claim[]>();

  for (const batch of sorted) {
    // Batch-level gates: stale base revision and resolved duplicates reject
    // the whole batch deterministically (never a partial application).
    if (batch.expectedDocumentRevision !== input.document.currentRevision) {
      for (const operation of batch.operations) {
        rejected.push({ operation, code: 'revision_conflict', message: `The batch targets document revision ${batch.expectedDocumentRevision} but the document is at ${input.document.currentRevision}.` });
      }
      continue;
    }
    const duplicate = batch.operations.some((operation) => resolvedDuplicateHashes.has(operationHash({ documentId: batch.documentId, targetId: operationTarget(operation), operation })));
    if (duplicate) {
      for (const operation of batch.operations) {
        rejected.push({ operation, code: 'duplicate_resolved_proposal', message: 'A materially identical proposal for this target already committed at this document revision.' });
      }
      continue;
    }
    for (const [index, operation] of batch.operations.entries()) {
      const validation = validateDocumentOperation(input.document, input.content, operation);
      if (!validation.ok) {
        rejected.push({ operation, code: validation.code, message: validation.message });
        continue;
      }
      if (operation.type === 'comment') {
        accepted.push(operation);
        continue;
      }
      const target = operationTarget(operation);
      if (target === null) throw new Error('A non-comment operation must have a conflict target.');
      const claims = targetClaims.get(target) ?? [];
      claims.push({ batch, operation, index });
      targetClaims.set(target, claims);
    }
  }

  for (const [target, claims] of targetClaims) {
    const operations = claims.map((claim) => claim.operation);
    if (operationsAreCompatible(operations)) {
      // Compatible claims are materially identical (only guards differ);
      // apply once, deterministically.
      const ordered = sortCompatible(operations);
      accepted.push(ordered[0]!);
      continue;
    }
    // Conflict path with bounded cycles: an unresolved conflict on the same
    // target at the same base revision bumps the cycle; past the budget the
    // competing claims are rejected and existing conflicts close unchanged.
    const openExisting = input.existingConflicts.filter((conflict) => conflict.targetId === target);
    const cycle = openExisting.length === 0 ? 1 : Math.max(...openExisting.map((conflict) => conflict.cycle)) + 1;
    if (cycle > policy.conflictPolicy.maxCyclesPerTarget) {
      for (const claim of claims) {
        rejected.push({ operation: claim.operation, code: 'conflict_cycle_limit', message: `The conflict budget for ${target} is exhausted after ${policy.conflictPolicy.maxCyclesPerTarget} cycles; the existing text is retained.` });
      }
      for (const existing of openExisting) {
        conflictChanges.push({ ...existing, status: 'closed_without_change', resolution: { type: 'retain_existing_text' } });
      }
      continue;
    }
    const conflict: DocumentConflict = {
      id: conflictIdFor(input.document.runId, target, input.document.currentRevision, cycle),
      runId: input.document.runId,
      documentId: input.document.id,
      targetId: target,
      baseDocumentRevision: input.document.currentRevision,
      competingOperationIds: claims.map((claim) => operationIdFor(claim.batch.id, claim.index)),
      cycle,
      maxCycles: policy.conflictPolicy.maxCyclesPerTarget,
      status: 'open',
      resolution: null,
    };
    conflicts.push(conflict);
    conflictChanges.push(conflict);
  }

  const { content: nextContent, applied } = applyOperations(input.content, accepted);
  const createsRevision = !canonicalEqual(input.content, nextContent);

  return {
    accepted,
    rejected,
    conflicts,
    conflictChanges,
    nextContent,
    createsRevision,
    applied,
  };
}

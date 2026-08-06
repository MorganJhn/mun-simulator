/**
 * Document operations (§ Phase 3 — collaborative document foundation).
 *
 * Content changes are operation-based: a batch of operations against an
 * expected document revision, settled deterministically. This module holds
 * the operation model, per-operation validation, the conflict model, and the
 * pure content-transformation functions (applyOperations, hashing, ordering).
 */
import { sha256Canonical } from './canonical-json.js';
import { DEFAULT_DOCUMENT_LOCK_POLICY, type CommitteeDocumentView, type DocumentLockPolicy, type ResolutionClause, type ResolutionDocumentContent, type ResolutionSubclause } from './documents.js';

export type DocumentOperation =
  | { type: 'set_title'; expectedDocumentRevision: number; title: string }
  | { type: 'add_clause'; clauseId: string; section: 'preambulatory' | 'operative'; afterClauseId: string | null; text: string }
  | { type: 'edit_clause'; clauseId: string; expectedClauseRevision: number; text: string }
  | { type: 'delete_clause'; clauseId: string; expectedClauseRevision: number }
  | { type: 'move_clause'; clauseId: string; afterClauseId: string | null }
  | { type: 'add_subclause'; clauseId: string; subclauseId: string; afterSubclauseId: string | null; text: string }
  | { type: 'edit_subclause'; clauseId: string; subclauseId: string; expectedSubclauseRevision: number; text: string }
  | { type: 'delete_subclause'; clauseId: string; subclauseId: string; expectedSubclauseRevision: number }
  | { type: 'comment'; targetId: string; text: string };

export interface DocumentOperationBatch {
  id: string;
  opportunityId: string;
  documentId: string;
  primaryRoomId: string | null;
  delegateId: string;
  expectedDocumentRevision: number;
  operations: DocumentOperation[];
  rationale: string;
  canonicalHash: string;
}

export interface RejectedDocumentOperation {
  operation: DocumentOperation;
  code: string;
  message?: string;
}

// ---------------------------------------------------------------------------
// Conflicts (§ Phase 3)
// ---------------------------------------------------------------------------

export type DocumentConflictStatus =
  | 'open'
  | 'awaiting_sponsor_resolution'
  | 'resolved'
  | 'closed_without_change';

export type DocumentConflictResolution =
  | { type: 'selected_variant'; operationId: string }
  | { type: 'merged_variant'; operationId: string }
  | { type: 'retain_existing_text' }
  | null;

export interface DocumentConflict {
  id: string;
  runId: string;
  documentId: string;
  targetId: string;
  baseDocumentRevision: number;
  competingOperationIds: string[];
  cycle: number;
  maxCycles: number;
  status: DocumentConflictStatus;
  resolution: DocumentConflictResolution;
}

export interface DocumentConflictPolicy {
  maxCyclesPerTarget: number;
  authority: 'sponsor_majority';
  tiePolicy: 'retain_existing_text';
  unresolvedAtDeadline: 'retain_existing_text';
}

export const DEFAULT_CONFLICT_POLICY: DocumentConflictPolicy = {
  maxCyclesPerTarget: 2,
  authority: 'sponsor_majority',
  tiePolicy: 'retain_existing_text',
  unresolvedAtDeadline: 'retain_existing_text',
};

export interface DocumentPolicy {
  lockPolicy: DocumentLockPolicy;
  conflictPolicy: DocumentConflictPolicy;
}

export const DEFAULT_DOCUMENT_POLICY: DocumentPolicy = {
  lockPolicy: DEFAULT_DOCUMENT_LOCK_POLICY,
  conflictPolicy: DEFAULT_CONFLICT_POLICY,
};

// ---------------------------------------------------------------------------
// Operation validation
// ---------------------------------------------------------------------------

export type OperationValidation =
  | { ok: true }
  | { ok: false; code: string; message: string };

const fail = (code: string, message: string): OperationValidation => ({ ok: false, code, message });

export function findClause(content: ResolutionDocumentContent, clauseId: string): { section: 'preambulatory' | 'operative'; clause: ResolutionClause } | undefined {
  for (const section of ['preambulatory', 'operative'] as const) {
    const clause = content[section === 'preambulatory' ? 'preambulatoryClauses' : 'operativeClauses'].find((item) => item.id === clauseId);
    if (clause) return { section, clause };
  }
  return undefined;
}

function findSubclause(clause: ResolutionClause, subclauseId: string): ResolutionSubclause | undefined {
  return clause.subclauses.find((item) => item.id === subclauseId);
}

/** § Phase 3: per-operation structural validation against the document and
 * its current content. Pure — the settlement applies it to every claim. */
export function validateDocumentOperation(document: Pick<CommitteeDocumentView, 'currentRevision'>, content: ResolutionDocumentContent, operation: DocumentOperation): OperationValidation {
  switch (operation.type) {
    case 'set_title':
      if (operation.expectedDocumentRevision !== document.currentRevision) return fail('revision_conflict', `The batch targets document revision ${operation.expectedDocumentRevision} but the document is at ${document.currentRevision}.`);
      if (operation.title.trim().length === 0) return fail('invalid_operation', 'The title must not be empty.');
      return { ok: true };
    case 'add_clause': {
      if (operation.text.trim().length === 0) return fail('invalid_operation', 'The clause text must not be empty.');
      if (findClause(content, operation.clauseId)) return fail('clause_already_exists', `Clause ${operation.clauseId} already exists.`);
      if (operation.afterClauseId !== null) {
        const anchor = findClause(content, operation.afterClauseId);
        if (!anchor) return fail('anchor_not_found', `Anchor clause ${operation.afterClauseId} does not exist.`);
        if (anchor.section !== operation.section) return fail('invalid_operation', 'The anchor clause must be in the same section.');
      }
      return { ok: true };
    }
    case 'edit_clause': {
      const found = findClause(content, operation.clauseId);
      if (!found) return fail('clause_not_found', `Clause ${operation.clauseId} does not exist.`);
      if (operation.expectedClauseRevision !== found.clause.revision) return fail('revision_conflict', `Clause ${operation.clauseId} is at revision ${found.clause.revision}, not ${operation.expectedClauseRevision}.`);
      if (operation.text.trim().length === 0) return fail('invalid_operation', 'The clause text must not be empty.');
      return { ok: true };
    }
    case 'delete_clause': {
      const found = findClause(content, operation.clauseId);
      if (!found) return fail('clause_not_found', `Clause ${operation.clauseId} does not exist.`);
      if (operation.expectedClauseRevision !== found.clause.revision) return fail('revision_conflict', `Clause ${operation.clauseId} is at revision ${found.clause.revision}, not ${operation.expectedClauseRevision}.`);
      return { ok: true };
    }
    case 'move_clause': {
      const found = findClause(content, operation.clauseId);
      if (!found) return fail('clause_not_found', `Clause ${operation.clauseId} does not exist.`);
      if (operation.afterClauseId !== null) {
        if (operation.afterClauseId === operation.clauseId) return fail('invalid_operation', 'A clause cannot be moved after itself.');
        const anchor = findClause(content, operation.afterClauseId);
        if (!anchor) return fail('anchor_not_found', `Anchor clause ${operation.afterClauseId} does not exist.`);
        if (anchor.section !== found.section) return fail('invalid_operation', 'The anchor clause must be in the same section.');
      }
      return { ok: true };
    }
    case 'add_subclause': {
      const found = findClause(content, operation.clauseId);
      if (!found) return fail('clause_not_found', `Clause ${operation.clauseId} does not exist.`);
      if (operation.text.trim().length === 0) return fail('invalid_operation', 'The subclause text must not be empty.');
      if (findSubclause(found.clause, operation.subclauseId)) return fail('subclause_already_exists', `Subclause ${operation.subclauseId} already exists.`);
      if (operation.afterSubclauseId !== null && !findSubclause(found.clause, operation.afterSubclauseId)) return fail('anchor_not_found', `Anchor subclause ${operation.afterSubclauseId} does not exist.`);
      return { ok: true };
    }
    case 'edit_subclause': {
      const found = findClause(content, operation.clauseId);
      if (!found) return fail('clause_not_found', `Clause ${operation.clauseId} does not exist.`);
      const subclause = findSubclause(found.clause, operation.subclauseId);
      if (!subclause) return fail('subclause_not_found', `Subclause ${operation.subclauseId} does not exist.`);
      if (operation.expectedSubclauseRevision !== subclause.revision) return fail('revision_conflict', `Subclause ${operation.subclauseId} is at revision ${subclause.revision}, not ${operation.expectedSubclauseRevision}.`);
      if (operation.text.trim().length === 0) return fail('invalid_operation', 'The subclause text must not be empty.');
      return { ok: true };
    }
    case 'delete_subclause': {
      const found = findClause(content, operation.clauseId);
      if (!found) return fail('clause_not_found', `Clause ${operation.clauseId} does not exist.`);
      const subclause = findSubclause(found.clause, operation.subclauseId);
      if (!subclause) return fail('subclause_not_found', `Subclause ${operation.subclauseId} does not exist.`);
      if (operation.expectedSubclauseRevision !== subclause.revision) return fail('revision_conflict', `Subclause ${operation.subclauseId} is at revision ${subclause.revision}, not ${operation.expectedSubclauseRevision}.`);
      return { ok: true };
    }
    case 'comment':
      if (operation.targetId.trim().length === 0) return fail('invalid_operation', 'The comment target must not be empty.');
      return { ok: true };
  }
}

// ---------------------------------------------------------------------------
// Conflict targeting and compatibility (§ Phase 3)
// ---------------------------------------------------------------------------

/** The conflict target of an operation: the thing it mutates. */
export function operationTarget(operation: DocumentOperation): string | null {
  switch (operation.type) {
    case 'set_title':
      return 'title';
    case 'add_clause':
    case 'edit_clause':
    case 'delete_clause':
    case 'move_clause':
      return operation.clauseId;
    case 'add_subclause':
    case 'edit_subclause':
    case 'delete_subclause':
      return operation.subclauseId;
    case 'comment':
      return null;
  }
}

/** Two claims on the same target conflict unless they are materially
 * identical (only concurrency guards differ). */
export function operationsAreCompatible(claims: DocumentOperation[]): boolean {
  if (claims.length < 2) return true;
  const first = normalizeDocumentOperation(claims[0]!);
  return claims.every((claim) => JSON.stringify(normalizeDocumentOperation(claim)) === JSON.stringify(first));
}

/** Deterministic ordering for compatible claims (identical content, so the
 * order is cosmetic but must be stable across replays). */
export function sortCompatible(claims: DocumentOperation[]): DocumentOperation[] {
  return [...claims].sort((a, b) => canonicalJsonOf(normalizeDocumentOperation(a)).localeCompare(canonicalJsonOf(normalizeDocumentOperation(b))));
}

/** Concurrency guards (expected*Revision) are not content; hashing and
 * duplicate detection ignore them. */
export function normalizeDocumentOperation(operation: DocumentOperation): DocumentOperation {
  switch (operation.type) {
    case 'set_title':
      return { type: 'set_title', expectedDocumentRevision: 0, title: operation.title };
    case 'add_clause':
      return { type: 'add_clause', clauseId: operation.clauseId, section: operation.section, afterClauseId: operation.afterClauseId, text: operation.text };
    case 'edit_clause':
      return { type: 'edit_clause', clauseId: operation.clauseId, expectedClauseRevision: 0, text: operation.text };
    case 'delete_clause':
      return { type: 'delete_clause', clauseId: operation.clauseId, expectedClauseRevision: 0 };
    case 'move_clause':
      return { type: 'move_clause', clauseId: operation.clauseId, afterClauseId: operation.afterClauseId };
    case 'add_subclause':
      return { type: 'add_subclause', clauseId: operation.clauseId, subclauseId: operation.subclauseId, afterSubclauseId: operation.afterSubclauseId, text: operation.text };
    case 'edit_subclause':
      return { type: 'edit_subclause', clauseId: operation.clauseId, subclauseId: operation.subclauseId, expectedSubclauseRevision: 0, text: operation.text };
    case 'delete_subclause':
      return { type: 'delete_subclause', clauseId: operation.clauseId, subclauseId: operation.subclauseId, expectedSubclauseRevision: 0 };
    case 'comment':
      return { type: 'comment', targetId: operation.targetId, text: operation.text };
  }
}

export interface OperationHashInput {
  documentId: string;
  targetId: string | null;
  operation: DocumentOperation;
}

/** § Phase 3: canonical proposal fingerprint — document, target, and
 * normalized operation. Used for resolved-duplicate suppression. */
export function operationHash(input: OperationHashInput): string {
  return sha256Canonical({
    documentId: input.documentId,
    targetId: input.targetId,
    operation: normalizeDocumentOperation(input.operation),
  });
}

export function canonicalEqual(a: ResolutionDocumentContent, b: ResolutionDocumentContent): boolean {
  return sha256Canonical(a) === sha256Canonical(b);
}

/** Deterministic batch ordering by id (ids embed the run and attempt). */
export function compareDocumentBatches(a: DocumentOperationBatch, b: DocumentOperationBatch): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Deterministic conflict id: run + target + base revision + cycle. */
export function conflictIdFor(runId: string, targetId: string, baseDocumentRevision: number, cycle: number): string {
  return `${runId}_dconf_${targetId}_${baseDocumentRevision}_${String(cycle).padStart(4, '0')}`;
}

// ---------------------------------------------------------------------------
// Content application (§ Phase 3)
// ---------------------------------------------------------------------------

export interface AppliedOperation {
  operation: DocumentOperation;
  /** The target's revision after application (null for title/move/comment). */
  committedRevision: number | null;
}

export interface ApplyOperationsResult {
  content: ResolutionDocumentContent;
  applied: AppliedOperation[];
}

function canonicalJsonOf(value: unknown): string {
  return JSON.stringify(value, Object.keys(value as object).sort());
}

/** Next deterministic orderKey: anchored → parent key + ordinal suffix;
 * appended → max numeric key + 1 (numeric keys sort naturally). */
function nextOrderKey(entries: Array<{ orderKey: string }>, anchor: { orderKey: string } | null): string {
  if (anchor) {
    const prefix = `${anchor.orderKey}.`;
    const children = entries.filter((entry) => entry.orderKey.startsWith(prefix)).length;
    return `${prefix}${children + 1}`;
  }
  let max = 0;
  for (const entry of entries) {
    const value = Number(entry.orderKey);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return String(max + 1).padStart(4, '0');
}

function clauseList(content: ResolutionDocumentContent, section: 'preambulatory' | 'operative'): ResolutionClause[] {
  return section === 'preambulatory' ? content.preambulatoryClauses : content.operativeClauses;
}

/** § Phase 3: apply accepted operations (already conflict-free) to produce
 * the next revision. The original content is never mutated.
 *
 * Ordering: mutating ops apply in settlement order; inserts apply in a
 * SECOND deterministic pass grouped by anchor and sorted by id, so two
 * writers adding after the same anchor produce the same layout regardless of
 * submission order, and an anchor created by an earlier batch is honored. */
export function applyOperations(content: ResolutionDocumentContent, accepted: DocumentOperation[]): ApplyOperationsResult {
  const next: ResolutionDocumentContent = JSON.parse(JSON.stringify(content)) as ResolutionDocumentContent;
  const applied: AppliedOperation[] = [];
  const originalAnchorExists = (clauseId: string): boolean => findClause(content, clauseId) !== undefined;
  const originalSubAnchorExists = (clause: ResolutionClause, subclauseId: string): boolean => findSubclause(clause, subclauseId) !== undefined;
  const clauseAdds: Array<Extract<DocumentOperation, { type: 'add_clause' }>> = [];
  const subclauseAdds: Array<Extract<DocumentOperation, { type: 'add_subclause' }>> = [];

  for (const operation of accepted) {
    switch (operation.type) {
      case 'set_title':
        next.title = operation.title;
        applied.push({ operation, committedRevision: null });
        break;
      case 'add_clause':
        clauseAdds.push(operation);
        break;
      case 'add_subclause':
        subclauseAdds.push(operation);
        break;
      case 'edit_clause': {
        const found = findClause(next, operation.clauseId);
        if (!found) throw new Error(`Clause ${operation.clauseId} is not present.`);
        found.clause.text = operation.text;
        found.clause.revision += 1;
        applied.push({ operation, committedRevision: found.clause.revision });
        break;
      }
      case 'delete_clause': {
        const found = findClause(next, operation.clauseId);
        if (!found) throw new Error(`Clause ${operation.clauseId} is not present.`);
        const list = clauseList(next, found.section);
        next[found.section === 'preambulatory' ? 'preambulatoryClauses' : 'operativeClauses'] = list.filter((clause) => clause.id !== operation.clauseId);
        applied.push({ operation, committedRevision: found.clause.revision + 1 });
        break;
      }
      case 'move_clause': {
        const found = findClause(next, operation.clauseId);
        if (!found) throw new Error(`Clause ${operation.clauseId} is not present.`);
        const list = clauseList(next, found.section);
        const moving = list.find((clause) => clause.id === operation.clauseId)!;
        const without = list.filter((clause) => clause.id !== operation.clauseId);
        let target = without;
        if (operation.afterClauseId !== null) {
          const index = without.findIndex((clause) => clause.id === operation.afterClauseId);
          if (index === -1) {
            if (originalAnchorExists(operation.afterClauseId)) target = [...without, moving];
            else throw new Error(`Anchor clause ${operation.afterClauseId} is not present.`);
          } else {
            target = [...without.slice(0, index + 1), moving, ...without.slice(index + 1)];
          }
        } else {
          target = [...without, moving];
        }
        next[found.section === 'preambulatory' ? 'preambulatoryClauses' : 'operativeClauses'] = target;
        applied.push({ operation, committedRevision: null });
        break;
      }
      case 'edit_subclause': {
        const found = findClause(next, operation.clauseId);
        if (!found) throw new Error(`Clause ${operation.clauseId} is not present.`);
        const subclause = findSubclause(found.clause, operation.subclauseId);
        if (!subclause) throw new Error(`Subclause ${operation.subclauseId} is not present.`);
        subclause.text = operation.text;
        subclause.revision += 1;
        applied.push({ operation, committedRevision: subclause.revision });
        break;
      }
      case 'delete_subclause': {
        const found = findClause(next, operation.clauseId);
        if (!found) throw new Error(`Clause ${operation.clauseId} is not present.`);
        const subclause = findSubclause(found.clause, operation.subclauseId);
        if (!subclause) throw new Error(`Subclause ${operation.subclauseId} is not present.`);
        found.clause.subclauses = found.clause.subclauses.filter((sub) => sub.id !== operation.subclauseId);
        applied.push({ operation, committedRevision: subclause.revision + 1 });
        break;
      }
      case 'comment':
        applied.push({ operation, committedRevision: null });
        break;
    }
  }

  // Insertion pass — grouped by (section, anchor) and sorted by id.
  const clauseGroups = new Map<string, Array<Extract<DocumentOperation, { type: 'add_clause' }>>>();
  for (const operation of clauseAdds) {
    const key = `${operation.section} ${operation.afterClauseId ?? ''}`;
    const group = clauseGroups.get(key) ?? [];
    group.push(operation);
    clauseGroups.set(key, group);
  }
  for (const group of clauseGroups.values()) {
    group.sort((a, b) => a.clauseId.localeCompare(b.clauseId));
    // The group shares one anchor: orderKeys derive from the anchor (each
    // inserted clause is its child), while positions chain after the
    // previously inserted clause so the group keeps submission-independent,
    // id-sorted layout.
    const anchorClause = group[0]!.afterClauseId === null ? null : clauseList(next, group[0]!.section).find((clause) => clause.id === group[0]!.afterClauseId) ?? null;
    if (group[0]!.afterClauseId !== null && anchorClause === null && !originalAnchorExists(group[0]!.afterClauseId)) {
      throw new Error(`Anchor clause ${group[0]!.afterClauseId} is not present.`);
    }
    let cursor: ResolutionClause | null = anchorClause;
    for (const operation of group) {
      const list = clauseList(next, operation.section);
      // A deleted anchor (or a null anchor) appends deterministically.
      const orderKey = nextOrderKey(list, anchorClause);
      const inserted: ResolutionClause = { id: operation.clauseId, kind: operation.section, orderKey, text: operation.text, revision: 1, subclauses: [] };
      if (cursor === null) {
        list.push(inserted);
      } else {
        const index = list.indexOf(cursor);
        list.splice(index + 1, 0, inserted);
      }
      cursor = inserted;
      applied.push({ operation, committedRevision: 1 });
    }
  }
  const subclauseGroups = new Map<string, Array<Extract<DocumentOperation, { type: 'add_subclause' }>>>();
  for (const operation of subclauseAdds) {
    const key = `${operation.clauseId} ${operation.afterSubclauseId ?? ''}`;
    const group = subclauseGroups.get(key) ?? [];
    group.push(operation);
    subclauseGroups.set(key, group);
  }
  for (const group of subclauseGroups.values()) {
    group.sort((a, b) => a.subclauseId.localeCompare(b.subclauseId));
    const first = group[0]!;
    const found = findClause(next, first.clauseId);
    if (!found) throw new Error(`Clause ${first.clauseId} is not present.`);
    const anchor = first.afterSubclauseId === null ? null : found.clause.subclauses.find((sub) => sub.id === first.afterSubclauseId) ?? null;
    if (first.afterSubclauseId !== null && anchor === null && !originalSubAnchorExists(found.clause, first.afterSubclauseId)) {
      throw new Error(`Anchor subclause ${first.afterSubclauseId} is not present.`);
    }
    let cursor: ResolutionSubclause | null = anchor;
    for (const operation of group) {
      const subclauses = found.clause.subclauses;
      const orderKey = nextOrderKey(subclauses, anchor);
      const inserted: ResolutionSubclause = { id: operation.subclauseId, orderKey, text: operation.text, revision: 1 };
      if (cursor === null) {
        subclauses.push(inserted);
      } else {
        const index = subclauses.indexOf(cursor);
        subclauses.splice(index + 1, 0, inserted);
      }
      cursor = inserted;
      applied.push({ operation, committedRevision: 1 });
    }
  }
  return { content: next, applied };
}

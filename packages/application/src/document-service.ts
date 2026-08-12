/**
 * Document service (§ Phase 3).
 *
 * The authoritative domain service for committee documents: creation,
 * operation proposals (attempt-scoped staging + settlement), submission,
 * Chair review, roles, and visibility. Every write is repository-mediated
 * and lands as a commit effect applied atomically by commitStep.
 */
import { NotFoundError, ConflictError, ValidationError } from './errors.js';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { editModeFor, validateRoleChange, canTransitionStatus, defaultStatusFor, defaultVisibilityFor, defaultWorkflowFor, type CommitteeDocumentType, type CommitteeDocumentView, type DocumentEditMode, type ResolutionDocumentContent } from '../../domain/src/documents.js';
import { operationHash, operationTarget, type DocumentOperation, type DocumentOperationBatch } from '../../domain/src/document-operations.js';
import { settleDocumentOperations } from './document-settlement.js';
import { documentEventVisibility } from './visibility-policy.js';
import type { CommitEffects, PendingDocumentOperationResult, PendingDocumentRevision, ProposedTraceEvent } from '../../domain/src/resolution-outcome.js';
import type { HarnessDatabase, SqliteDocumentRepository } from '../../persistence/src/index.js';
import { delegationHasRight } from '../../domain/src/scenario-policy.js';

export interface ProposedDocumentCommit {
  events: ProposedTraceEvent[];
  effects: CommitEffects;
}

export interface CreateDocumentInput {
  runId: string;
  delegateId: string;
  documentType: CommitteeDocumentType;
  title: string;
  topic: string;
  context: string;
  content?: ResolutionDocumentContent;
}

export interface ProposeOperationsInput {
  runId: string;
  delegateId: string;
  documentId: string;
  opportunityId: string;
  rationale: string;
  operations: DocumentOperation[];
  context: string;
  finalCycle?: boolean;
  isSponsor?: boolean;
  controllerType?: 'delegate' | 'chair';
  attemptId?: string | null;
  activityId?: string | null;
  invocationId?: string | null;
}

export interface SubmitDocumentInput {
  runId: string;
  documentId: string;
  delegateId: string;
  opportunityId: string;
  submittedRevision: number;
  contentHash: string;
}

export type ReviewDraftResolutionCommand =
  | {
      action: 'approve_draft_resolution';
      documentId: string;
      expectedRevision: number;
      assignedSymbol?: string;
    }
  | {
      action: 'reject_draft_resolution';
      documentId: string;
      expectedRevision: number;
      rejectionCode: string;
      summary: string;
      revisable: boolean;
    };

export type ReviewDraftResolutionInput =
  | (Extract<ReviewDraftResolutionCommand, { action: 'approve_draft_resolution' }> & { runId: string; delegateId: string })
  | (Extract<ReviewDraftResolutionCommand, { action: 'reject_draft_resolution' }> & { runId: string; delegateId: string });

export interface SetDocumentRolesInput {
  runId: string;
  documentId: string;
  delegateId: string;
  role: 'sponsor' | 'signatory';
  action: 'add' | 'remove';
}

/** Human-readable summary of one operation (public event text). */
export function documentOperationSummary(operation: DocumentOperation): string {
  switch (operation.type) {
    case 'set_title':
      return `setting the title to “${operation.title}”`;
    case 'set_topic':
      return `setting the topic to “${operation.topic}”`;
    case 'add_clause':
      return `adding a ${operation.section} clause`;
    case 'edit_clause':
      return `editing clause ${operation.clauseId}`;
    case 'delete_clause':
      return `deleting clause ${operation.clauseId}`;
    case 'move_clause':
      return `moving clause ${operation.clauseId}`;
    case 'add_subclause':
      return `adding a subclause to clause ${operation.clauseId}`;
    case 'edit_subclause':
      return `editing subclause ${operation.subclauseId}`;
    case 'delete_subclause':
      return `deleting subclause ${operation.subclauseId}`;
    case 'comment':
      return `commenting on ${operation.targetId}`;
  }
}

export class DocumentService {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly documents: SqliteDocumentRepository,
  ) {}

  private titleOf(runId: string, documentId: string): string {
    return this.documents.currentRevision(runId, documentId).content.title;
  }

  private delegateCountry(runId: string, delegateId: string): string {
    const delegate = this.store.delegates(runId).find((item) => item.id === delegateId);
    return delegate?.country ?? delegateId;
  }

  private load(runId: string, documentId: string): { document: CommitteeDocumentView; content: ResolutionDocumentContent } {
    const document = this.documents.get(runId, documentId);
    if (!document) throw new NotFoundError(`Document ${documentId} not found in run ${runId}`);
    const content = this.documents.currentRevision(runId, documentId).content;
    return { document, content };
  }

  listContributions(runId: string, documentId: string) {
    return this.documents.listContributions(runId, documentId);
  }

  roleDelegateIds(runId: string, documentId: string, role: 'sponsor' | 'signatory') {
    return this.documents.roleDelegateIds(runId, documentId, role);
  }

  // -------------------------------------------------------------------------
  // Creation
  // -------------------------------------------------------------------------

  createDocument(input: CreateDocumentInput): ProposedDocumentCommit {
    const run = this.store.getRun(input.runId);
    if (!run) throw new NotFoundError('Run not found');
    if (input.documentType === 'draft_resolution') {
      const branchId = run.activeBranchId;
      const closed = branchId ? this.store.timelines.documentPolicyState(input.runId, branchId).draftResolutionCreationClosed : 0;
      if (closed === 1) throw new ValidationError('The draft-resolution deadline has passed; new draft resolutions are closed.', 'document_not_editable');
      const active = this.documents.listVisible({ runId: input.runId, viewerDelegateId: null, operator: true }).filter((item) => item.documentType === 'draft_resolution' && !['rejected','withdrawn','superseded'].includes(item.status)).length;
      const cap = this.store.scenario(input.runId).draftResolutionPolicy.maxActiveDraftResolutions;
      if (active >= cap) throw new ValidationError(`The committee already has ${cap} active draft resolutions. Blocs must merge or withdraw a draft before creating another.`, 'draft_resolution_cap_reached');
    }
    const ordinal = this.store.identities.reserve(input.runId, 'committee_document');
    const id = `doc_${input.runId}_${String(ordinal).padStart(6, '0')}`;
    const createdByDelegateId = input.delegateId;
    const ownerDelegateId = input.documentType === 'position_paper' ? createdByDelegateId : createdByDelegateId;
    const status = defaultStatusFor(input.documentType);
    const editMode: DocumentEditMode = editModeFor({ document: { documentType: input.documentType, status }, context: input.context, finalCycle: false, isSponsor: true });
    const visibilityScope = defaultVisibilityFor(input.documentType);
    const workflowKind = defaultWorkflowFor(input.documentType);
    const content: ResolutionDocumentContent = input.content ?? { title: input.title, topic: input.topic, preambulatoryClauses: [], operativeClauses: [] };
    // §audit PRIV-01: event visibility derives from the authoritative
    // document scope, never the document type. Committee-scope events are
    // delegate_private on the transport (operator stream only).
    const eventVisibility = documentEventVisibility({ visibilityScope, ownerDelegateId, createdByDelegateId }, createdByDelegateId);
    const events: ProposedTraceEvent[] = [{
      visibility: eventVisibility,
      type: 'document.created',
      content: eventVisibility === 'public'
        ? `The Chair recognizes a new ${input.documentType === 'draft_resolution' ? 'draft resolution' : 'working paper'} “${input.title}” by ${this.delegateCountry(input.runId, createdByDelegateId)}.`
        : `${this.delegateCountry(input.runId, createdByDelegateId)} prepares a ${visibilityScope === 'committee' ? 'working paper' : 'position paper'} on “${input.topic}”.`,
      actorId: eventVisibility === 'public' ? null : createdByDelegateId,
      payload: { documentId: id, documentType: input.documentType, visibilityScope },
    }];
    return {
      events,
      effects: {
        documentCreates: [{
          id,
          runId: input.runId,
          documentType: input.documentType,
          status,
          editMode,
          title: input.title,
          topic: input.topic,
          ownerDelegateId,
          primaryRoomId: null,
          createdByDelegateId,
          createdStepSeq: run.stepSeq + 1,
          visibilityScope,
          workflowKind,
          content,
        }],
      },
    };
  }

  // -------------------------------------------------------------------------
  // Operation proposals (staged, attempt-scoped) + settlement
  // -------------------------------------------------------------------------

  /**
   * §audit ARCH-02: named for its two responsibilities — settle the
   * operation batch against the current revision AND stage every row
   * against the owning step attempt (record_state 'staged'; cancellation
   * abandons them, commitStep commits/rejects them). Not a pure proposal
   * generator: the staging write is deliberate (attempt-scoped
   * observability + retry/fencing), and the name says so.
   */
  settleAndStageDocumentOperations(input: ProposeOperationsInput): ProposedDocumentCommit {
    const run = this.store.getRun(input.runId);
    if (!run) throw new NotFoundError('Run not found');
    const { document, content } = this.load(input.runId, input.documentId);
    // v2 Task 8 (§10.5): batch identity is ATTEMPT-SCOPED and deterministic —
    // the ordinal counts batches of THIS attempt, so a replayed attempt
    // produces the identical batch id and different attempts never collide
    // (attempt ids are unique per step/epoch/retry).
    const batchOrdinal = input.attemptId === undefined || input.attemptId === null ? this.documents.countBatches(input.runId) + 1 : this.documents.countBatchesForAttempt(input.runId, input.attemptId) + 1;
    const batchId = `dbat_${input.attemptId ?? 'direct'}_${input.runId}_${String(batchOrdinal).padStart(6, '0')}`;

    // § Phase 3: the backend (not UI) enforces the phase lock.
    const mode = editModeFor({ document, context: input.context, finalCycle: input.finalCycle ?? false, isSponsor: input.isSponsor ?? false });
    const gate = (operation: DocumentOperation): boolean => {
      if (mode === 'editable') return true;
      if (mode === 'comments_only') return operation.type === 'comment';
      return false;
    };

    const batch: DocumentOperationBatch = {
      id: batchId,
      opportunityId: input.opportunityId,
      documentId: input.documentId,
      primaryRoomId: document.primaryRoomId,
      delegateId: input.delegateId,
      expectedDocumentRevision: document.currentRevision,
      operations: input.operations,
      rationale: input.rationale,
      canonicalHash: sha256Canonical({ documentId: input.documentId, expectedDocumentRevision: document.currentRevision, operations: input.operations }),
    };

    // Resolved-duplicate suppression: a materially identical proposal that
    // already committed for this delegate at this base revision is rejected.
    const resolvedDuplicateHashes = new Set<string>();
    for (const operation of input.operations) {
      const hash = operationHash({ documentId: input.documentId, targetId: operationTarget(operation), operation });
      if (this.documents.hasResolvedDuplicate(input.documentId, input.delegateId, hash, document.currentRevision)) resolvedDuplicateHashes.add(hash);
    }

    // The backend (not UI) enforces the phase lock BEFORE settlement: a
    // locked document must never produce a revision, so gated operations
    // never reach the merge.
    const gated = input.operations.some((operation) => !gate(operation));
    const settlement = gated
      ? { accepted: [] as DocumentOperation[], rejected: [] as { operation: DocumentOperation; code: string; message?: string }[], conflicts: [], conflictChanges: [], nextContent: content, createsRevision: false, applied: [] }
      : settleDocumentOperations({
          document,
          content,
          batches: [batch],
          existingConflicts: this.documents.listOpenConflicts(input.runId, input.documentId),
          resolvedDuplicateHashes,
        });

    // Stage every operation row against the owning attempt (cancellation
    // marks them abandoned; commitStep commits/rejects them).
    const staged: PendingDocumentOperationResult[] = input.operations.map((operation, index) => {
      const applied = settlement.applied.find((item) => item.operation === operation);
      const rejection = settlement.rejected.find((item) => item.operation === operation);
      const lockedOut = !gate(operation);
      const status = lockedOut ? 'rejected' : settlement.accepted.includes(operation) ? 'committed' : 'rejected';
      const rejectionCode = lockedOut ? 'document_not_editable' : rejection?.code ?? null;
      return {
        id: `${batchId}_op${String(index + 1).padStart(3, '0')}`,
        runId: input.runId,
        documentId: input.documentId,
        roomId: document.primaryRoomId,
        batchId,
        authorDelegateId: input.delegateId,
        controllerType: input.controllerType ?? 'delegate',
        baseDocumentRevision: document.currentRevision,
        operation,
        operationHash: operationHash({ documentId: input.documentId, targetId: operationTarget(operation), operation }),
        status,
        rejectionCode,
        stepAttemptId: input.attemptId ?? null,
        activityId: input.activityId ?? null,
        invocationId: input.invocationId ?? null,
        committedRevision: status === 'committed' ? (applied?.committedRevision ?? null) : null,
        committedStepId: null,
        recordState: 'staged',
      };
    });
    this.documents.insertOperations(staged);

    const country = this.delegateCountry(input.runId, input.delegateId);
    const title = this.titleOf(input.runId, input.documentId);
    // §audit PRIV-01: operation events inherit the document's authoritative scope.
    const eventVisibility = documentEventVisibility(document, input.delegateId);
    const events: ProposedTraceEvent[] = [{
      visibility: eventVisibility,
      type: 'document.operation_proposed',
      content: `${country} proposes ${input.operations.length} operation${input.operations.length === 1 ? '' : 's'} on “${title}”: ${input.operations.map(documentOperationSummary).join('; ')}.`,
      actorId: input.delegateId,
      payload: { documentId: input.documentId, batchId, baseDocumentRevision: document.currentRevision },
    }];
    for (const operation of settlement.accepted) {
      events.push({
        visibility: eventVisibility,
        type: 'document.operation_accepted',
        content: `${country}'s proposal is accepted: ${documentOperationSummary(operation)} of “${title}”.`,
        actorId: input.delegateId,
        payload: { documentId: input.documentId, batchId, operationType: operation.type, targetId: operationTarget(operation) },
      });
    }
    for (const rejection of settlement.rejected) {
      if (!gate(rejection.operation)) continue;
      events.push({
        visibility: eventVisibility,
        type: 'document.operation_rejected',
        content: `The Chair rules ${country}'s proposal out of order: ${rejection.message ?? rejection.code}.`,
        actorId: input.delegateId,
        payload: { documentId: input.documentId, batchId, operationType: rejection.operation.type, code: rejection.code },
      });
    }
    for (const operation of input.operations) {
      if (!gate(operation)) {
        events.push({
          visibility: eventVisibility,
          type: 'document.operation_rejected',
          content: `The Chair rules ${country}'s proposal out of order: the document is not editable in this context.`,
          actorId: input.delegateId,
          payload: { documentId: input.documentId, batchId, operationType: operation.type, code: 'document_not_editable' },
        });
      }
    }

    const effects: CommitEffects = { documentOperationResults: staged };
    if (settlement.createsRevision) {
      // v2 Task 1: the revision identity is reserved from the durable
      // document sequence (never branchHead.currentRevision + 1 — the
      // abandoned-future numbering must not be reused); the parent encodes
      // branch ancestry (the active branch head's revision).
      const revision = this.documents.reserveDocumentRevision(input.documentId);
      const nextRevision: PendingDocumentRevision = {
        id: `${input.documentId}_r${String(revision).padStart(8, '0')}`,
        documentId: input.documentId,
        revision,
        parentRevision: document.currentRevision,
        content: settlement.nextContent,
        contentHash: sha256Canonical(settlement.nextContent),
        settlementCycle: settlement.conflicts.length === 0 ? null : Math.max(...settlement.conflicts.map((conflict) => conflict.cycle)),
      };
      effects.documentRevisionCreates = [nextRevision];
    }
    if (settlement.conflictChanges.length > 0) {
      effects.documentConflictChanges = settlement.conflictChanges;
    }
    return { events, effects };
  }

  // -------------------------------------------------------------------------
  // Submission (immutable candidate)
  // -------------------------------------------------------------------------

  submitDocument(input: SubmitDocumentInput): ProposedDocumentCommit {
    const { document, content } = this.load(input.runId, input.documentId);
    if (!canTransitionStatus(document.status, 'submitted')) {
      throw new ValidationError(`Document ${input.documentId} (${document.status}) cannot be submitted.`, 'invalid_status_transition');
    }
    if (input.submittedRevision !== document.currentRevision) {
      throw new ConflictError(`The submitted revision ${input.submittedRevision} is not the current revision ${document.currentRevision}.`, 'revision_conflict');
    }
    const current = this.documents.currentRevision(input.runId, input.documentId);
    if (input.contentHash !== current.contentHash) {
      throw new ValidationError('The submitted content hash does not match the current revision.', 'content_hash_mismatch');
    }
    if (document.documentType === 'draft_resolution') {
      const policy = this.store.scenario(input.runId).draftResolutionPolicy;
      const sponsors = this.documents.roleDelegateIds(input.runId, input.documentId, 'sponsor').length;
      const signatories = this.documents.roleDelegateIds(input.runId, input.documentId, 'signatory').length;
      const requiredSignatories = policy.minSignatories.mode === 'absolute' ? policy.minSignatories.count : Math.ceil(this.store.delegates(input.runId).length * policy.minSignatories.percentage / 100);
      const failures: Array<{ criterion: string; required: number | boolean; actual: number | boolean }> = [];
      if (content.title.trim().length === 0) failures.push({ criterion: 'title', required: true, actual: false });
      if (content.topic.trim().length === 0) failures.push({ criterion: 'topic', required: true, actual: false });
      if (sponsors < policy.minSponsors) failures.push({ criterion: 'sponsors', required: policy.minSponsors, actual: sponsors });
      if (signatories < requiredSignatories) failures.push({ criterion: 'signatories', required: requiredSignatories, actual: signatories });
      if (content.preambulatoryClauses.length < policy.requiredPreambulatoryClauses) failures.push({ criterion: 'preambulatory_clauses', required: policy.requiredPreambulatoryClauses, actual: content.preambulatoryClauses.length });
      if (content.operativeClauses.length < policy.requiredOperativeClauses) failures.push({ criterion: 'operative_clauses', required: policy.requiredOperativeClauses, actual: content.operativeClauses.length });
      if (failures.length > 0) throw Object.assign(new ValidationError('The draft resolution does not meet the configured submission criteria.', 'draft_resolution_criteria_failed'), { details: { failures } });
    }
    const country = this.delegateCountry(input.runId, input.delegateId);
    const title = this.titleOf(input.runId, input.documentId);
    const eventVisibility = documentEventVisibility(document, input.delegateId);
    return {
      events: [{
        visibility: eventVisibility,
        type: 'document.submitted',
        content: `${country} submits “${title}” for Chair review.`,
        actorId: input.delegateId,
        payload: { documentId: input.documentId, submittedRevision: input.submittedRevision, contentHash: input.contentHash },
      }],
      effects: {
        documentStatusChanges: [{
          documentId: input.documentId,
          status: 'submitted',
          editMode: 'read_only',
          submittedRevision: input.submittedRevision,
          submittedContentHash: input.contentHash,
          rejectionCode: null,
          rejectionSummary: null,
        }],
      },
    };
  }

  // -------------------------------------------------------------------------
  // Chair review (persistence + domain service now; transport in Phase 7)
  // -------------------------------------------------------------------------

  reviewDraftResolution(input: ReviewDraftResolutionInput): ProposedDocumentCommit {
    const { document } = this.load(input.runId, input.documentId);
    if (input.action === 'approve_draft_resolution') {
      if (input.expectedRevision !== document.currentRevision) {
        throw new ConflictError(`The review targets revision ${input.expectedRevision} but the document is at ${document.currentRevision}.`, 'revision_conflict');
      }
      if (!canTransitionStatus(document.status, 'approved')) {
        throw new ValidationError(`Document ${input.documentId} (${document.status}) cannot be approved.`, 'invalid_status_transition');
      }
      const title = this.titleOf(input.runId, input.documentId);
      const eventVisibility = documentEventVisibility(document, input.delegateId);
      return {
        events: [{
          visibility: eventVisibility,
          type: 'document.approved',
          content: `The Chair approves the draft resolution “${title}”${input.assignedSymbol === undefined ? '' : ` under symbol ${input.assignedSymbol}`}.`,
          actorId: input.delegateId,
          payload: { documentId: input.documentId, approvedRevision: input.expectedRevision, ...(input.assignedSymbol === undefined ? {} : { assignedSymbol: input.assignedSymbol }) },
        }],
        effects: {
          documentStatusChanges: [{
            documentId: input.documentId,
            status: 'approved',
            editMode: 'frozen',
            submittedRevision: document.submittedRevision,
            submittedContentHash: document.submittedContentHash,
            rejectionCode: null,
            rejectionSummary: null,
            documentType: 'draft_resolution',
            ...(input.assignedSymbol === undefined ? {} : { assignedSymbol: input.assignedSymbol }),
          }],
        },
      };
    }
    // reject_draft_resolution
    if (input.expectedRevision !== document.currentRevision) {
      throw new ConflictError(`The review targets revision ${input.expectedRevision} but the document is at ${document.currentRevision}.`, 'revision_conflict');
    }
    const target = input.revisable ? 'active' : 'rejected';
    if (!canTransitionStatus(document.status, target)) {
      throw new ValidationError(`Document ${input.documentId} (${document.status}) cannot be rejected.`, 'invalid_status_transition');
    }
    // § Phase 3: rejection preserves the prior submission — submitted_revision
    // and submitted_content_hash stay frozen on the row (COALESCE in commitStep).
    const title = this.titleOf(input.runId, input.documentId);
    const eventVisibility = documentEventVisibility(document, input.delegateId);
    return {
      events: [{
        visibility: eventVisibility,
        type: 'document.rejected',
        content: `The Chair rejects the submission of “${title}”: ${input.summary}${input.revisable ? ' The sponsors may revise and resubmit.' : ''}`,
        actorId: input.delegateId,
        payload: { documentId: input.documentId, rejectionCode: input.rejectionCode, revisable: input.revisable },
      }],
      effects: {
        documentStatusChanges: [{
          documentId: input.documentId,
          status: target,
          editMode: input.revisable ? 'editable' : 'read_only',
          submittedRevision: document.submittedRevision,
          submittedContentHash: document.submittedContentHash,
          rejectionCode: input.rejectionCode,
          rejectionSummary: input.summary,
        }],
      },
    };
  }

  // -------------------------------------------------------------------------
  // Roles and visibility
  // -------------------------------------------------------------------------

  setRoles(input: SetDocumentRolesInput): ProposedDocumentCommit {
    const { document } = this.load(input.runId, input.documentId);
    const delegate = this.store.delegates(input.runId).find((item) => item.id === input.delegateId);
    const scenario = this.store.scenario(input.runId);
    const requiredRight = input.role === 'sponsor' ? 'sponsor_document' : 'sign_document';
    if (!delegate || !delegationHasRight(scenario, delegate, requiredRight)) throw new ValidationError(`This delegation type cannot become a ${input.role}.`, 'document_role_conflict');
    const roleValidation = validateRoleChange({ documentType: document.documentType, role: input.role, action: input.action });
    if (!roleValidation.ok) {
      throw Object.assign(new Error(roleValidation.message), { code: roleValidation.code });
    }
    if (document.status === 'submitted' || document.status === 'approved' || document.editMode === 'frozen') {
      throw new ValidationError('A submitted or approved document cannot change sponsors.', 'document_not_editable');
    }
    const currentSponsors = this.documents.roleDelegateIds(input.runId, input.documentId, 'sponsor');
    const currentSignatories = this.documents.roleDelegateIds(input.runId, input.documentId, 'signatory');
    if (input.action === 'add' && input.role === 'signatory' && currentSponsors.includes(input.delegateId)) throw new ValidationError('A sponsor cannot also be a signatory of the same draft resolution.', 'document_role_conflict');
    if (input.action === 'add' && input.role === 'sponsor') {
      const sponsoredElsewhere = this.documents.listAll(input.runId).some((item) => item.id !== input.documentId && item.documentType === 'draft_resolution' && !['rejected','withdrawn','superseded'].includes(item.status) && this.documents.roleDelegateIds(input.runId, item.id, 'sponsor').includes(input.delegateId));
      if (sponsoredElsewhere) throw new ValidationError('A delegation may sponsor only one active draft resolution.', 'sponsor_exclusive');
    }
    const country = this.delegateCountry(input.runId, input.delegateId);
    const eventVisibility = documentEventVisibility(document, input.delegateId);
    return {
      events: [{
        visibility: eventVisibility,
        type: 'document.role_changed',
        content: input.action === 'add'
          ? `${country} becomes a ${input.role} of “${this.titleOf(input.runId, input.documentId)}”.`
          : `${country} is no longer a ${input.role} of “${this.titleOf(input.runId, input.documentId)}”.`,
        actorId: input.delegateId,
        payload: { documentId: input.documentId, role: input.role, action: input.action, delegateId: input.delegateId },
      }],
      effects: {
        documentRoleChanges: [
          ...(input.action === 'add' && input.role === 'sponsor' && currentSignatories.includes(input.delegateId) ? [{ documentId: input.documentId, delegateId: input.delegateId, role: 'signatory' as const, action: 'remove' as const }] : []),
          {
          documentId: input.documentId,
          delegateId: input.delegateId,
          role: input.role,
          action: input.action,
          },
        ],
      },
    };
  }

  /** § Phase 3: visibility enforcement — private documents are visible only
   * to their owner/creator and the Chair (operator). */
  listVisible(runId: string, viewerDelegateId: string | null, operator: boolean): CommitteeDocumentView[] {
    return this.documents.listVisible({ runId, viewerDelegateId, operator });
  }

  get(runId: string, documentId: string): CommitteeDocumentView | undefined {
    return this.documents.get(runId, documentId);
  }

  listRevisions(runId: string, documentId: string): ReturnType<SqliteDocumentRepository['listRevisions']> {
    this.load(runId, documentId);
    return this.documents.listRevisions(runId, documentId);
  }

  getRevision(runId: string, documentId: string, revision: number): ReturnType<SqliteDocumentRepository['getRevision']> {
    this.load(runId, documentId);
    return this.documents.getRevision(runId, documentId, revision);
  }
}

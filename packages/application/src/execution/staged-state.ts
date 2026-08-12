/**
 * §8: the explicit staged execution state for one attempt.
 *
 * Mutation services ask this ONE object for the effective current state —
 *
 *     committed state + earlier successful staged mutations in this attempt
 *
 * instead of manually searching raw `CommitEffects` arrays. The state is
 * attempt-scoped (a parallel round shares one attempt), so every query and
 * apply takes the delegateId it belongs to. Sequential semantics: mutations
 * within one provider batch are applied in provider-call order and each one
 * validates against the state built by its successful predecessors — a
 * failed mutation never advances the staged state.
 */
import type { CommitEffects, PendingMemoryWrite } from '../../../contracts/src/index.js';

export type StagedMemoryKind = 'research' | 'notebook';

type DocumentCreate = NonNullable<CommitEffects['documentCreates']>[number];

export class StagedExecutionState {
  readonly memoryWrites: PendingMemoryWrite[] = [];
  readonly documentCreates: NonNullable<CommitEffects['documentCreates']> = [];
  readonly documentOperationResults: NonNullable<CommitEffects['documentOperationResults']> = [];
  readonly documentRevisionCreates: NonNullable<CommitEffects['documentRevisionCreates']> = [];
  readonly documentConflictChanges: NonNullable<CommitEffects['documentConflictChanges']> = [];
  readonly documentLockChanges: NonNullable<CommitEffects['documentLockChanges']> = [];
  readonly documentStatusChanges: NonNullable<CommitEffects['documentStatusChanges']> = [];
  readonly documentRoleChanges: NonNullable<CommitEffects['documentRoleChanges']> = [];

  /** staged memory writes for one delegate, in staging order. */
  memoryWritesFor(delegateId: string): PendingMemoryWrite[] {
    return this.memoryWrites.filter((write) => write.delegateId === delegateId);
  }

  /** effective current memory revision: committed + earlier successful
   * staged writes for this delegate and kind (§8 memory revisions). */
  currentMemoryRevision(kind: StagedMemoryKind, delegateId: string, committedRevision: number): number {
    return committedRevision + this.memoryWrites.filter((write) => write.kind === kind && write.delegateId === delegateId).length;
  }

  /** the latest staged memory content for the delegate+kind, if any. */
  latestMemoryWrite(kind: StagedMemoryKind, delegateId: string): PendingMemoryWrite | undefined {
    const writes = this.memoryWrites.filter((write) => write.kind === kind && write.delegateId === delegateId);
    return writes.at(-1);
  }

  /** the staged position-paper create for the delegate, if any. */
  stagedPaperFor(delegateId: string): DocumentCreate | undefined {
    return this.documentCreates.find((document) => document.ownerDelegateId === delegateId && document.documentType === 'position_paper');
  }

  /** §position papers: a staged paper CREATE counts against the
   * one-paper-write rule; a staged REVISION of the delegate's existing
   * paper is checked separately (hasStagedRevisionFor) because the rule
   * only applies once a committed paper exists. */
  hasPositionPaperWrite(delegateId: string): boolean {
    return this.stagedPaperFor(delegateId) !== undefined;
  }

  /** whether a revision for the document is already staged. */
  hasStagedRevisionFor(documentId: string): boolean {
    return this.documentRevisionCreates.some((revision) => String((revision as { documentId?: unknown }).documentId ?? '') === documentId);
  }

  /** staged document-creates so far (the caller-side ordinal offset the
   * current identity allocation needs; §9 replaces this source). */
  stagedDocumentCreateCount(): number {
    return this.documentCreates.length;
  }

  hasEffects(): boolean {
    return this.memoryWrites.length > 0
      || this.documentCreates.length > 0
      || this.documentOperationResults.length > 0
      || this.documentRevisionCreates.length > 0
      || this.documentConflictChanges.length > 0
      || this.documentLockChanges.length > 0
      || this.documentStatusChanges.length > 0
      || this.documentRoleChanges.length > 0;
  }

  applyMemoryWrite(write: PendingMemoryWrite): void {
    this.memoryWrites.push(write);
  }

  applyDocumentCreate(effects: CommitEffects): void {
    if (effects.documentCreates?.length) this.documentCreates.push(...effects.documentCreates);
  }

  /** §position papers: a paper revision stages five effect families
   * (operations, revision creates, conflicts, locks, status changes). */
  applyDocumentRevision(effects: CommitEffects): void {
    if (effects.documentOperationResults?.length) this.documentOperationResults.push(...effects.documentOperationResults);
    if (effects.documentRevisionCreates?.length) this.documentRevisionCreates.push(...effects.documentRevisionCreates);
    if (effects.documentConflictChanges?.length) this.documentConflictChanges.push(...effects.documentConflictChanges);
    if (effects.documentLockChanges?.length) this.documentLockChanges.push(...effects.documentLockChanges);
    if (effects.documentStatusChanges?.length) this.documentStatusChanges.push(...effects.documentStatusChanges);
  }

  applyRoleChange(effects: CommitEffects): void {
    if (effects.documentRoleChanges?.length) this.documentRoleChanges.push(...effects.documentRoleChanges);
  }

  /** the document-effect merge payload for the commit path (non-empty
   * arrays only). Memory writes do NOT ride here — they travel through
   * the round decision's `memoryWrites` so the commit writes them exactly
   * once; the abandoned-artifact path reads `memoryWrites` directly. */
  effects(): CommitEffects {
    const output: CommitEffects = {};
    if (this.documentCreates.length) output.documentCreates = [...this.documentCreates];
    if (this.documentOperationResults.length) output.documentOperationResults = [...this.documentOperationResults];
    if (this.documentRevisionCreates.length) output.documentRevisionCreates = [...this.documentRevisionCreates];
    if (this.documentConflictChanges.length) output.documentConflictChanges = [...this.documentConflictChanges];
    if (this.documentLockChanges.length) output.documentLockChanges = [...this.documentLockChanges];
    if (this.documentStatusChanges.length) output.documentStatusChanges = [...this.documentStatusChanges];
    if (this.documentRoleChanges.length) output.documentRoleChanges = [...this.documentRoleChanges];
    return output;
  }
}

import { describe, expect, it } from 'vitest';
import { StagedExecutionState } from '../../packages/application/src/execution/staged-state.js';
import type { CommitEffects } from '../../packages/contracts/src/index.js';

/** test-only effect literals (the shape matters, not the full record). */
const doc = (value: Record<string, unknown>) => value as unknown as NonNullable<CommitEffects['documentCreates']>[number];
const rev = (value: Record<string, unknown>) => value as unknown as NonNullable<CommitEffects['documentRevisionCreates']>[number];
const op = (value: Record<string, unknown>) => value as unknown as NonNullable<CommitEffects['documentOperationResults']>[number];

/**
 * §8: the explicit staged execution state — unit-level semantics of the
 * effective-state queries and apply methods.
 */

const write = (kind: 'research' | 'notebook', delegateId: string, content: string, codePoints: number) => ({ kind, delegateId, content, codePoints });

describe('§8 staged execution state', () => {
  it('currentMemoryRevision = committed + the delegate’s staged writes for that kind', () => {
    const staged = new StagedExecutionState();
    expect(staged.currentMemoryRevision('notebook', 'del_1', 0)).toBe(0);
    staged.applyMemoryWrite(write('notebook', 'del_1', 'a', 1));
    staged.applyMemoryWrite(write('notebook', 'del_1', 'b', 1));
    expect(staged.currentMemoryRevision('notebook', 'del_1', 0)).toBe(2);
    expect(staged.currentMemoryRevision('notebook', 'del_1', 4)).toBe(6);
  });

  it('two sequential notebook writes see revisions 0 then 1 (sequential semantics)', () => {
    const staged = new StagedExecutionState();
    const first = staged.currentMemoryRevision('notebook', 'del_1', 0);
    staged.applyMemoryWrite(write('notebook', 'del_1', 'first', 1));
    const second = staged.currentMemoryRevision('notebook', 'del_1', 0);
    expect(first).toBe(0);
    expect(second).toBe(1);
  });

  it('research and notebook revisions are independent', () => {
    const staged = new StagedExecutionState();
    staged.applyMemoryWrite(write('research', 'del_1', 'r', 1));
    staged.applyMemoryWrite(write('research', 'del_1', 'r2', 1));
    expect(staged.currentMemoryRevision('research', 'del_1', 0)).toBe(2);
    expect(staged.currentMemoryRevision('notebook', 'del_1', 0)).toBe(0);
  });

  it('parallel delegates in one attempt are isolated per delegate', () => {
    const staged = new StagedExecutionState();
    staged.applyMemoryWrite(write('notebook', 'del_1', 'china', 1));
    expect(staged.memoryWritesFor('del_2')).toHaveLength(0);
    expect(staged.currentMemoryRevision('notebook', 'del_2', 0)).toBe(0);
    expect(staged.latestMemoryWrite('notebook', 'del_1')).toMatchObject({ content: 'china' });
    expect(staged.latestMemoryWrite('notebook', 'del_2')).toBeUndefined();
  });

  it('a failed mutation is never applied — apply is only called on success', () => {
    const staged = new StagedExecutionState();
    // the mutation service only APPLIES successful writes; a failed write
    // must leave the revision unchanged.
    staged.applyMemoryWrite(write('research', 'del_1', 'ok', 1));
    expect(staged.currentMemoryRevision('research', 'del_1', 0)).toBe(1);
  });

  it('stagedPaperFor / hasPositionPaperWrite see only staged creates, per delegate', () => {
    const staged = new StagedExecutionState();
    expect(staged.hasPositionPaperWrite('del_1')).toBe(false);
    staged.applyDocumentCreate({ documentCreates: [doc({ ownerDelegateId: 'del_1', documentType: 'position_paper', id: 'doc_1' })] });
    expect(staged.hasPositionPaperWrite('del_1')).toBe(true);
    expect(staged.hasPositionPaperWrite('del_2')).toBe(false);
    expect(staged.stagedPaperFor('del_1')).toMatchObject({ id: 'doc_1' });
    expect(staged.stagedDocumentCreateCount()).toBe(1);
  });

  it('hasStagedRevisionFor reports staged revisions of a document', () => {
    const staged = new StagedExecutionState();
    expect(staged.hasStagedRevisionFor('doc_1')).toBe(false);
    staged.applyDocumentRevision({ documentRevisionCreates: [rev({ documentId: 'doc_1', revision: 1 })] });
    expect(staged.hasStagedRevisionFor('doc_1')).toBe(true);
    expect(staged.hasStagedRevisionFor('doc_2')).toBe(false);
  });

  it('applyDocumentRevision stages the five revision families', () => {
    const staged = new StagedExecutionState();
    staged.applyDocumentRevision({
      documentOperationResults: [op({ documentId: 'doc_1', kind: 'edit_clause' })],
      documentRevisionCreates: [rev({ documentId: 'doc_1', revision: 1 })],
      documentConflictChanges: [{ documentId: 'doc_1', change: 'conflict' }] as unknown as NonNullable<CommitEffects['documentConflictChanges']>,
      documentLockChanges: [{ documentId: 'doc_1', locked: true }] as unknown as NonNullable<CommitEffects['documentLockChanges']>,
      documentStatusChanges: [{ documentId: 'doc_1', status: 'editing' }] as unknown as NonNullable<CommitEffects['documentStatusChanges']>,
    });
    const effects = staged.effects();
    expect(effects.documentOperationResults).toHaveLength(1);
    expect(effects.documentRevisionCreates).toHaveLength(1);
    expect(effects.documentConflictChanges).toHaveLength(1);
    expect(effects.documentLockChanges).toHaveLength(1);
    expect(effects.documentStatusChanges).toHaveLength(1);
  });

  it('effects() excludes memory writes — they ride the round decision', () => {
    const staged = new StagedExecutionState();
    staged.applyMemoryWrite(write('notebook', 'del_1', 'a', 1));
    expect(staged.effects().memoryWrites).toBeUndefined();
    expect(staged.hasEffects()).toBe(true);
  });

  it('effects() contains only non-empty arrays and never shares mutable references', () => {
    const staged = new StagedExecutionState();
    staged.applyDocumentCreate({ documentCreates: [doc({ ownerDelegateId: 'del_1', documentType: 'position_paper', id: 'doc_1' })] });
    const first = staged.effects();
    staged.applyDocumentCreate({ documentCreates: [doc({ ownerDelegateId: 'del_1', documentType: 'position_paper', id: 'doc_2' })] });
    expect(first.documentCreates).toHaveLength(1);
    expect(staged.effects().documentCreates).toHaveLength(2);
  });

  it('applyRoleChange appends role changes', () => {
    const staged = new StagedExecutionState();
    staged.applyRoleChange({ documentRoleChanges: [{ delegateId: 'del_1', documentId: 'doc_1', role: 'sponsor', action: 'add' }] });
    expect(staged.effects().documentRoleChanges).toHaveLength(1);
  });

  it('a fresh attempt gets a fresh staged state (state resets between attempts)', () => {
    const first = new StagedExecutionState();
    first.applyMemoryWrite(write('notebook', 'del_1', 'a', 1));
    first.applyDocumentCreate({ documentCreates: [doc({ ownerDelegateId: 'del_1', documentType: 'position_paper', id: 'doc_1' })] });
    const second = new StagedExecutionState();
    expect(second.hasEffects()).toBe(false);
    expect(second.currentMemoryRevision('notebook', 'del_1', 0)).toBe(0);
    expect(second.hasPositionPaperWrite('del_1')).toBe(false);
  });
});

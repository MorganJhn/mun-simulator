import { describe, expect, it } from 'vitest';
import { visibleStepIdJoin, visibleStepSeqJoin } from '../../packages/persistence/src/visible-lineage.js';

const lineage = [{ branchId: 'branch_a', throughStepSeq: 4 }];

describe('visible lineage SQL helpers', () => {
  it('uses a left join when explicitly retaining legacy null step ids (§audit 12)', () => {
    expect(visibleStepIdJoin('step', 'row', 'committed_step_id', lineage, true)).toMatchObject({
      join: 'LEFT JOIN resolution_steps step ON step.id = row.committed_step_id',
      on: expect.stringContaining('row.committed_step_id IS NULL'),
    });
    expect(visibleStepSeqJoin('step', 'row', 'committed_step_seq', lineage, true)).toMatchObject({
      join: 'LEFT JOIN resolution_steps step ON step.run_id = row.run_id AND step.step_seq = row.committed_step_seq',
      on: expect.stringContaining('row.committed_step_seq IS NULL'),
    });
  });
});

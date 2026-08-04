-- Version 4: link invocations to the committed resolution step that produced them.
ALTER TABLE invocations ADD COLUMN step_seq INTEGER;
-- Backfill committed invocations: the committing step is the earliest step whose
-- creation timestamp follows the invocation's (parallel invocations all start
-- inside the step window and finish before the step commits).
UPDATE invocations SET step_seq = (
  SELECT MIN(step_rows.step_seq) FROM resolution_steps AS step_rows
  WHERE step_rows.run_id = invocations.run_id AND step_rows.created_at >= invocations.created_at
) WHERE invocations.stage = 'committed';
CREATE INDEX IF NOT EXISTS idx_invocations_step ON invocations(run_id, step_seq);

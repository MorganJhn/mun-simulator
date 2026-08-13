-- Direct and diplomatic messages are branch-sensitive private facts. Human
-- actions occur between commits, so their branch position is explicit rather
-- than inferred from the last committed step.
ALTER TABLE delegate_messages ADD COLUMN branch_id TEXT REFERENCES run_timeline_branches(id);
ALTER TABLE delegate_messages ADD COLUMN branch_step_seq INTEGER;

UPDATE delegate_messages
SET branch_id = (SELECT s.branch_id FROM resolution_steps s WHERE s.id=delegate_messages.committed_step_id),
    branch_step_seq = (SELECT s.step_seq FROM resolution_steps s WHERE s.id=delegate_messages.committed_step_id)
WHERE committed_step_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS delegate_messages_lineage
  ON delegate_messages(run_id, branch_id, branch_step_seq, created_at);

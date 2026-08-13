-- Participation windows created while an attempt is in flight belong to that
-- attempt and branch, not to the last committed step. This keeps a window
-- opened after a checkpoint from leaking through a rollback to that checkpoint.
ALTER TABLE participation_windows ADD COLUMN branch_id TEXT REFERENCES run_timeline_branches(id);
ALTER TABLE participation_windows ADD COLUMN opened_attempt_id TEXT REFERENCES step_attempts(id);

-- Historical committed windows can be attributed to their opening step. Rows
-- without a durable branch anchor remain NULL and are hidden by active reads.
UPDATE participation_windows
SET branch_id = (
  SELECT s.branch_id FROM resolution_steps s
  WHERE s.id = participation_windows.opened_step_id
)
WHERE branch_id IS NULL AND opened_step_id IS NOT NULL;

-- Every historical run needs the full allocator namespace set. Earlier
-- migrations seeded only namespaces with existing rows; a never-used
-- namespace still needs its durable next ordinal before integrity can prove
-- that future allocation will not silently start from an absent record.
INSERT OR IGNORE INTO run_identity_sequences(run_id, namespace, next_ordinal)
SELECT r.id, n.namespace, 1
FROM runs r
CROSS JOIN (
  SELECT 'committee_document' AS namespace
  UNION ALL SELECT 'committee_session'
  UNION ALL SELECT 'deliberation_room'
  UNION ALL SELECT 'draft_resolution_question'
  UNION ALL SELECT 'timeline_branch'
  UNION ALL SELECT 'delegate_control_assignment'
  UNION ALL SELECT 'preparation_round'
  UNION ALL SELECT 'document_operation_batch'
) n;

CREATE INDEX IF NOT EXISTS participation_windows_lineage
  ON participation_windows(run_id, branch_id, status, opened_attempt_id);

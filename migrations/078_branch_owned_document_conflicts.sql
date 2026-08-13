-- Conflicts are branch-owned state: a resolution on a child branch must not
-- overwrite the parent branch's still-auditable conflict row.
ALTER TABLE committee_document_conflicts ADD COLUMN branch_id TEXT REFERENCES run_timeline_branches(id);
ALTER TABLE committee_document_conflicts ADD COLUMN branch_step_seq INTEGER;

UPDATE committee_document_conflicts
SET branch_id = (
      SELECT s.branch_id FROM resolution_steps s
      WHERE s.id = committee_document_conflicts.opened_step_id
    ),
    branch_step_seq = (
      SELECT s.step_seq FROM resolution_steps s
      WHERE s.id = committee_document_conflicts.opened_step_id
    )
WHERE branch_id IS NULL;

CREATE INDEX IF NOT EXISTS committee_document_conflicts_lineage
ON committee_document_conflicts(run_id, document_id, branch_id, branch_step_seq, target_id, base_document_revision, cycle);

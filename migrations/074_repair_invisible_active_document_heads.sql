-- Repair 068 mirror heads that cannot be visible on the active branch.
-- A document created after an ancestor's fork cutoff belongs to its creation
-- branch, not to the currently active sibling branch.
WITH RECURSIVE chain(run_id, active_branch_id, branch_id, parent_branch_id, fork_checkpoint_id, run_step_seq, depth) AS (
  SELECT r.id, r.active_branch_id, b.id, b.parent_branch_id, b.fork_checkpoint_id, r.step_seq, 0
  FROM runs r JOIN run_timeline_branches b ON b.id = r.active_branch_id
  UNION ALL
  SELECT c.run_id, c.active_branch_id, b.id, b.parent_branch_id, b.fork_checkpoint_id, c.run_step_seq, c.depth + 1
  FROM chain c JOIN run_timeline_branches b ON b.id = c.parent_branch_id
), lineage AS (
  SELECT c.run_id, c.active_branch_id, c.branch_id, COALESCE(f.step_seq, c.run_step_seq) AS through_step_seq
  FROM (
    SELECT chain.*, LAG(fork_checkpoint_id) OVER (PARTITION BY run_id ORDER BY depth) AS child_fork_id
    FROM chain
  ) c
  LEFT JOIN run_phase_checkpoints f ON f.id = c.child_fork_id
), invisible AS (
  SELECT h.run_id, h.branch_id, h.document_id, s.branch_id AS creation_branch_id
  FROM committee_document_branch_heads h
  JOIN runs r ON r.id = h.run_id AND r.active_branch_id = h.branch_id
  JOIN committee_documents d ON d.id = h.document_id AND d.run_id = h.run_id
  JOIN resolution_steps s ON s.id = d.created_step_id
  WHERE NOT EXISTS (
    SELECT 1 FROM lineage l
    WHERE l.run_id = h.run_id AND l.active_branch_id = h.branch_id
      AND l.branch_id = s.branch_id AND s.step_seq <= l.through_step_seq
  )
)
INSERT OR IGNORE INTO committee_document_branch_heads(run_id, branch_id, document_id, status, edit_mode, title, topic, current_revision, submitted_revision, submitted_content_hash, submitted_step_id, reviewed_step_id, approved_step_id, rejection_code, rejection_summary, assigned_symbol, updated_at)
SELECT h.run_id, invisible.creation_branch_id, h.document_id, h.status, h.edit_mode, h.title, h.topic, h.current_revision,
       h.submitted_revision, h.submitted_content_hash, h.submitted_step_id, h.reviewed_step_id, h.approved_step_id,
       h.rejection_code, h.rejection_summary, h.assigned_symbol, h.updated_at
FROM committee_document_branch_heads h
JOIN invisible ON invisible.run_id = h.run_id AND invisible.branch_id = h.branch_id AND invisible.document_id = h.document_id;

WITH RECURSIVE chain(run_id, active_branch_id, branch_id, parent_branch_id, fork_checkpoint_id, run_step_seq, depth) AS (
  SELECT r.id, r.active_branch_id, b.id, b.parent_branch_id, b.fork_checkpoint_id, r.step_seq, 0
  FROM runs r JOIN run_timeline_branches b ON b.id = r.active_branch_id
  UNION ALL
  SELECT c.run_id, c.active_branch_id, b.id, b.parent_branch_id, b.fork_checkpoint_id, c.run_step_seq, c.depth + 1
  FROM chain c JOIN run_timeline_branches b ON b.id = c.parent_branch_id
), lineage AS (
  SELECT c.run_id, c.active_branch_id, c.branch_id, COALESCE(f.step_seq, c.run_step_seq) AS through_step_seq
  FROM (
    SELECT chain.*, LAG(fork_checkpoint_id) OVER (PARTITION BY run_id ORDER BY depth) AS child_fork_id
    FROM chain
  ) c
  LEFT JOIN run_phase_checkpoints f ON f.id = c.child_fork_id
), invisible AS (
  SELECT r.run_id, r.branch_id, r.document_id, s.branch_id AS creation_branch_id
  FROM committee_document_branch_roles r
  JOIN runs u ON u.id = r.run_id AND u.active_branch_id = r.branch_id
  JOIN committee_documents d ON d.id = r.document_id AND d.run_id = r.run_id
  JOIN resolution_steps s ON s.id = d.created_step_id
  WHERE NOT EXISTS (
    SELECT 1 FROM lineage l
    WHERE l.run_id = r.run_id AND l.active_branch_id = r.branch_id
      AND l.branch_id = s.branch_id AND s.step_seq <= l.through_step_seq
  )
)
INSERT OR IGNORE INTO committee_document_branch_roles(run_id, branch_id, document_id, delegate_id, role, created_at)
SELECT r.run_id, invisible.creation_branch_id, r.document_id, r.delegate_id, r.role, r.created_at
FROM committee_document_branch_roles r
JOIN invisible ON invisible.run_id = r.run_id AND invisible.branch_id = r.branch_id AND invisible.document_id = r.document_id;

WITH RECURSIVE chain(run_id, active_branch_id, branch_id, parent_branch_id, fork_checkpoint_id, run_step_seq, depth) AS (
  SELECT r.id, r.active_branch_id, b.id, b.parent_branch_id, b.fork_checkpoint_id, r.step_seq, 0
  FROM runs r JOIN run_timeline_branches b ON b.id = r.active_branch_id
  UNION ALL
  SELECT c.run_id, c.active_branch_id, b.id, b.parent_branch_id, b.fork_checkpoint_id, c.run_step_seq, c.depth + 1
  FROM chain c JOIN run_timeline_branches b ON b.id = c.parent_branch_id
), lineage AS (
  SELECT c.run_id, c.active_branch_id, c.branch_id, COALESCE(f.step_seq, c.run_step_seq) AS through_step_seq
  FROM (
    SELECT chain.*, LAG(fork_checkpoint_id) OVER (PARTITION BY run_id ORDER BY depth) AS child_fork_id
    FROM chain
  ) c
  LEFT JOIN run_phase_checkpoints f ON f.id = c.child_fork_id
), invisible AS (
  SELECT h.run_id, h.branch_id, h.document_id
  FROM committee_document_branch_heads h
  JOIN runs r ON r.id = h.run_id AND r.active_branch_id = h.branch_id
  JOIN committee_documents d ON d.id = h.document_id AND d.run_id = h.run_id
  JOIN resolution_steps s ON s.id = d.created_step_id
  WHERE NOT EXISTS (
    SELECT 1 FROM lineage l
    WHERE l.run_id = h.run_id AND l.active_branch_id = h.branch_id
      AND l.branch_id = s.branch_id AND s.step_seq <= l.through_step_seq
  )
)
DELETE FROM committee_document_branch_roles
WHERE EXISTS (
  SELECT 1 FROM invisible
  WHERE invisible.run_id = committee_document_branch_roles.run_id
    AND invisible.branch_id = committee_document_branch_roles.branch_id
    AND invisible.document_id = committee_document_branch_roles.document_id
);

WITH RECURSIVE chain(run_id, active_branch_id, branch_id, parent_branch_id, fork_checkpoint_id, run_step_seq, depth) AS (
  SELECT r.id, r.active_branch_id, b.id, b.parent_branch_id, b.fork_checkpoint_id, r.step_seq, 0
  FROM runs r JOIN run_timeline_branches b ON b.id = r.active_branch_id
  UNION ALL
  SELECT c.run_id, c.active_branch_id, b.id, b.parent_branch_id, b.fork_checkpoint_id, c.run_step_seq, c.depth + 1
  FROM chain c JOIN run_timeline_branches b ON b.id = c.parent_branch_id
), lineage AS (
  SELECT c.run_id, c.active_branch_id, c.branch_id, COALESCE(f.step_seq, c.run_step_seq) AS through_step_seq
  FROM (
    SELECT chain.*, LAG(fork_checkpoint_id) OVER (PARTITION BY run_id ORDER BY depth) AS child_fork_id
    FROM chain
  ) c
  LEFT JOIN run_phase_checkpoints f ON f.id = c.child_fork_id
), invisible AS (
  SELECT h.run_id, h.branch_id, h.document_id
  FROM committee_document_branch_heads h
  JOIN runs r ON r.id = h.run_id AND r.active_branch_id = h.branch_id
  JOIN committee_documents d ON d.id = h.document_id AND d.run_id = h.run_id
  JOIN resolution_steps s ON s.id = d.created_step_id
  WHERE NOT EXISTS (
    SELECT 1 FROM lineage l
    WHERE l.run_id = h.run_id AND l.active_branch_id = h.branch_id
      AND l.branch_id = s.branch_id AND s.step_seq <= l.through_step_seq
  )
)
DELETE FROM committee_document_branch_heads
WHERE EXISTS (
  SELECT 1 FROM invisible
  WHERE invisible.run_id = committee_document_branch_heads.run_id
    AND invisible.branch_id = committee_document_branch_heads.branch_id
    AND invisible.document_id = committee_document_branch_heads.document_id
);

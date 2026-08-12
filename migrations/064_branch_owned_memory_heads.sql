-- §timeline-064 Task 2: branch-owned memory heads + collision-safe revision
-- allocator. Memory revisions stay immutable facts; current memory is a
-- branch head pointer, never "largest revision" and never a copied synthetic
-- revision.

CREATE TABLE memory_branch_heads (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  kind TEXT NOT NULL CHECK (kind IN ('research','notebook')),
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, branch_id, delegate_id, kind)
);

CREATE INDEX memory_branch_heads_branch
ON memory_branch_heads(run_id, branch_id, delegate_id, kind);

-- Collision-safe revision allocator per (run, delegate, kind).
CREATE TABLE memory_revision_sequences (
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  kind TEXT NOT NULL CHECK (kind IN ('research','notebook')),
  next_revision INTEGER NOT NULL CHECK (next_revision >= 0),
  PRIMARY KEY (run_id, delegate_id, kind)
);

-- Seed sequences from the maximum historical revision + 1 for each
-- (run, delegate, kind). Gaps on failed attempts are acceptable; reuse is not.
INSERT INTO memory_revision_sequences(run_id, delegate_id, kind, next_revision)
SELECT run_id, delegate_id, 'research', COALESCE(MAX(revision), -1) + 1
FROM research_revisions GROUP BY run_id, delegate_id
UNION ALL
SELECT run_id, delegate_id, 'notebook', COALESCE(MAX(revision), -1) + 1
FROM notebook_revisions GROUP BY run_id, delegate_id;

-- Backfill branch heads from branch-visible lineage, NOT from run-global
-- MAX(revision): for each branch, the newest revision whose committing step
-- lies on that branch's ancestry chain with fork cutoffs honored. Bootstrap
-- revisions (NULL committed_step_seq) are explicitly global and visible on
-- every branch — they are seeded only where no lineage-provable head exists,
-- so an abandoned-future revision never becomes an ancestor's head.
WITH RECURSIVE chain(anchor_id, branch_id, parent_branch_id, fork_checkpoint_id, depth) AS (
  SELECT b.id, b.id, b.parent_branch_id, b.fork_checkpoint_id, 0
  FROM run_timeline_branches b
  UNION ALL
  SELECT c.anchor_id, b.id, b.parent_branch_id, b.fork_checkpoint_id, c.depth + 1
  FROM run_timeline_branches b JOIN chain c ON b.id = c.parent_branch_id
),
lineage AS (
  SELECT c.anchor_id, c.branch_id AS visible_branch,
    COALESCE(f.step_seq, (SELECT MAX(step_seq) FROM resolution_steps WHERE branch_id = c.branch_id)) AS through_step_seq
  FROM (
    SELECT anchor_id, branch_id, LAG(fork_checkpoint_id) OVER (PARTITION BY anchor_id ORDER BY depth) AS child_fork_id
    FROM chain
  ) c
  LEFT JOIN run_phase_checkpoints f ON f.id = c.child_fork_id
)
INSERT INTO memory_branch_heads(run_id, branch_id, delegate_id, kind, revision, updated_at)
SELECT rv.run_id, l.anchor_id, rv.delegate_id, rv.kind, MAX(rv.revision), '064-backfill'
FROM lineage l
JOIN resolution_steps s ON s.branch_id = l.visible_branch AND s.step_seq <= l.through_step_seq
JOIN (
  SELECT run_id, delegate_id, 'research' AS kind, revision, committed_step_seq FROM research_revisions
  UNION ALL
  SELECT run_id, delegate_id, 'notebook' AS kind, revision, committed_step_seq FROM notebook_revisions
) rv ON rv.run_id = s.run_id AND rv.committed_step_seq = s.step_seq
GROUP BY rv.run_id, l.anchor_id, rv.delegate_id, rv.kind;

-- Bootstrap rows (NULL committed_step_seq, revision 0) are explicitly global:
-- visible on every branch when no lineage-provable revision exists.
INSERT INTO memory_branch_heads(run_id, branch_id, delegate_id, kind, revision, updated_at)
SELECT rv.run_id, b.id, rv.delegate_id, rv.kind, rv.revision, '064-backfill'
FROM run_timeline_branches b
JOIN (
  SELECT run_id, delegate_id, 'research' AS kind, revision FROM research_revisions WHERE committed_step_seq IS NULL
  UNION ALL
  SELECT run_id, delegate_id, 'notebook' AS kind, revision FROM notebook_revisions WHERE committed_step_seq IS NULL
) rv ON rv.run_id = b.run_id
WHERE NOT EXISTS (
  SELECT 1 FROM memory_branch_heads h
  WHERE h.run_id = rv.run_id AND h.branch_id = b.id AND h.delegate_id = rv.delegate_id AND h.kind = rv.kind
);

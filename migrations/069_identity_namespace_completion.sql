-- v2 Task 8: finish durable identity allocation — backfill sequence rows
-- for the namespaces that previously derived ordinals from mutable
-- collection sizes (MAX(ordinal)+1 / row counts).
--
-- run_identity_sequences rows are lazily created by the allocator
-- (INSERT OR IGNORE) for NEW runs; existing runs get their starting
-- ordinals here, seeded from persisted rows so the sequence never trails
-- history (gaps are fine, reuse is not).

INSERT OR IGNORE INTO run_identity_sequences(run_id, namespace, next_ordinal)
SELECT run_id, 'timeline_branch', COALESCE(MAX(ordinal), 0) + 1
FROM run_timeline_branches
GROUP BY run_id;

INSERT OR IGNORE INTO run_identity_sequences(run_id, namespace, next_ordinal)
SELECT run_id, 'delegate_control_assignment', COUNT(*) + 1
FROM delegate_control_assignments
GROUP BY run_id;

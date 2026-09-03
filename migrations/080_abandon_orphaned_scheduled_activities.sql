-- 080: abandon orphaned scheduled activities of terminal attempts.
-- Fence-loop retries seeded scheduled activity rows that no attempt ever
-- started; settle them so preflight and projections stop seeing phantom
-- open work. Idempotent: only scheduled rows of non-running attempts move.
UPDATE activities SET status='abandoned'
WHERE status='scheduled'
AND step_attempt_id IN (SELECT id FROM step_attempts WHERE status <> 'running');

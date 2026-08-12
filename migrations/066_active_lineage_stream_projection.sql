-- §timeline-064 Task 4: active-lineage stream projection.
--
-- The main proceedings stream must show only the ACTIVE lineage's events
-- plus explicitly-global control events; abandoned-future events remain in
-- the append-only runtime_events spine for audit. Events therefore carry
-- explicit timeline scope, attempts carry branch ownership, and the
-- projection state records the lineage it was built for so a lineage change
-- (rollback/branch switch) forces a clean generation rebuild.

ALTER TABLE step_attempts ADD COLUMN branch_id TEXT REFERENCES run_timeline_branches(id);

ALTER TABLE runtime_events ADD COLUMN timeline_scope TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE runtime_events ADD COLUMN branch_id TEXT REFERENCES run_timeline_branches(id);

ALTER TABLE stream_projection_state ADD COLUMN active_branch_id TEXT;
ALTER TABLE stream_projection_state ADD COLUMN lineage_hash TEXT NOT NULL DEFAULT '';

-- Backfill runtime_events: committed events get their step's branch.
UPDATE runtime_events
SET branch_id = (SELECT s.branch_id FROM resolution_steps s WHERE s.id = runtime_events.committed_step_id)
WHERE committed_step_id IS NOT NULL;

-- Backfill step_attempts: the branch of the first event that carries the
-- attempt (events above carry committed-step branches; the attempt's own
-- committed step is the strongest evidence).
UPDATE step_attempts
SET branch_id = (
  SELECT e.branch_id FROM runtime_events e
  WHERE e.step_attempt_id = step_attempts.id AND e.branch_id IS NOT NULL
  ORDER BY e.stream_seq LIMIT 1
)
WHERE branch_id IS NULL;

-- Backfill runtime_events still without a branch: live activity tied to an
-- attempt inherits the attempt's branch.
UPDATE runtime_events
SET branch_id = (SELECT a.branch_id FROM step_attempts a WHERE a.id = runtime_events.step_attempt_id)
WHERE branch_id IS NULL AND step_attempt_id IS NOT NULL;

-- Committed events are branch-scoped; the rest stay 'legacy' (visible in
-- every projection — the documented compatibility rule for pre-066 rows).
UPDATE runtime_events
SET timeline_scope = 'branch'
WHERE committed_step_id IS NOT NULL AND branch_id IS NOT NULL;

CREATE INDEX idx_runtime_events_timeline_scope
  ON runtime_events(run_id, timeline_scope, branch_id, stream_seq);

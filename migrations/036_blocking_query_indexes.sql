-- §corrective S9 (§11.5): the blocking predicate queries room-turn and
-- question opportunities scoped by (run, WINDOW, status) — the pre-existing
-- delegate_action_opportunities_run index leads on delegate_id, forcing a
-- scan of the run's full opportunity history for window-scoped lookups.
CREATE INDEX IF NOT EXISTS idx_opportunities_window_status_delegate
  ON delegate_action_opportunities(run_id, window_id, status, delegate_id);

-- The other two hot blocking shapes are already covered:
--   delegate_action_submissions(run_id, opportunity_id, status, delegate_id)
--     (migration 031)
--   delegate_control_assignments(run_id, delegate_id, status)
--     (migration 027, delegate_control_run_delegate)

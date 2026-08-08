-- §corrective S11 (§13.9): composite indexes for the session/cycle-scoped
-- planning snapshot and the blocking/opportunity lookups. Existing indexes
-- already cover:
--   deliberation_room_messages(run_id, room_id, room_seq)        (migration 025)
--   room_scheduler_decisions(run_id, cycle, step_seq)            (migration 025)
CREATE INDEX IF NOT EXISTS idx_rooms_session_status
  ON deliberation_rooms(run_id, parent_session_id, status, created_step_seq, id);

CREATE INDEX IF NOT EXISTS idx_room_budgets_cycle
  ON deliberation_room_cycle_budgets(run_id, room_id, cycle);

CREATE INDEX IF NOT EXISTS idx_opportunities_cycle_room
  ON delegate_action_opportunities(run_id, cycle, room_id, delegate_id, status);

CREATE INDEX IF NOT EXISTS idx_room_wakes_cycle
  ON room_wakes(run_id, cycle, room_id, delegate_id);

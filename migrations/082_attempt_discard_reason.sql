-- 082: one commit path — persist the discard reason alongside the attempt
-- status (no new status value). Fenced discards (worker_fenced /
-- stale_execution / stale_attempt_state) and hold discards (gsl_awaiting,
-- hold_requires_operator_action, awaiting_delegate_input) settle to the same
-- 'abandoned' status but stay distinguishable via discard_reason.
ALTER TABLE step_attempts ADD COLUMN discard_reason TEXT;

-- A preparation intervention is consumed by one step attempt. Recovery may
-- restore only that attempt's work; another attempt's delivered command must
-- remain consumed.
ALTER TABLE preparation_interventions
  ADD COLUMN consumed_attempt_id TEXT REFERENCES step_attempts(id);

CREATE INDEX IF NOT EXISTS idx_preparation_interventions_consumed_attempt
  ON preparation_interventions(run_id, status, consumed_attempt_id);

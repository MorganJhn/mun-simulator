-- Version 12: structured run failure and attempt optimistic-concurrency
-- fields (remediation addendum §2.5, §4.5, §5.4).
-- Structured run failure JSON (replaces the legacy runs.error text).
ALTER TABLE runs ADD COLUMN failure_json TEXT;

-- The authoritative state hash the attempt planned against; validated at
-- commit time so a stale attempt can never commit (§4.5).
ALTER TABLE step_attempts ADD COLUMN state_before_hash TEXT;

-- Retry identity is separate from the fencing epoch (§5.3-§5.4): the fencing
-- epoch stays constant for a coordinator loop; retries increment this ordinal.
ALTER TABLE step_attempts ADD COLUMN retry_ordinal INTEGER NOT NULL DEFAULT 1;

-- §corrective F0: fence create-run reservation ownership.
--
-- A lease expiry must not let a stale holder delete, complete, fail, or
-- renew a reservation that a new holder has taken over. Every reservation
-- therefore carries a random holder token and a monotonic generation; all
-- ownership transitions are CAS updates keyed on (holder_token, generation).
--
-- Legacy reserved rows (pre-migration) have NULL holder_token and
-- generation 0; the takeover CAS matches them via `holder_token IS ?`
-- with a NULL observation, so they participate in the fence immediately.
ALTER TABLE create_run_requests ADD COLUMN holder_token TEXT;
ALTER TABLE create_run_requests ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0;

-- Version 54: structured provider-incident context.
--
-- Incidents used to record only a normalized kind + message; conference
-- settlement also recorded provider_transport for EVERY failure class,
-- hiding validation/fencing/context bugs behind transport noise. This
-- migration adds a structured details column carrying the normalized
-- failure kind, the original harness/provider error code, HTTP status,
-- retryability, and whether a synthetic fallback answer was used.
--
-- Secrets are never written here: details are assembled by the settlement
-- policy layer from typed errors (status/code/snippet) and redacted
-- response snippets only.
ALTER TABLE preparation_provider_incidents ADD COLUMN details TEXT;

CREATE INDEX IF NOT EXISTS idx_preparation_incidents_details_kind
  ON preparation_provider_incidents(run_id, failure_kind);

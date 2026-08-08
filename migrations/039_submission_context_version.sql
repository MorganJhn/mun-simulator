-- §corrective S5: delegate action submissions echo the window context
-- version (real optimistic-concurrency control). A stale client submission
-- carrying an older version is rejected at submit time — the backend stays
-- authoritative when the UI context is stale.
ALTER TABLE delegate_action_submissions ADD COLUMN expected_context_version INTEGER NOT NULL DEFAULT 1;

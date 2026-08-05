-- Version 9: command idempotency records (revision directive §17).
-- application_commands gains a structured failure slot so a repeated
-- command ID can replay the stored failure instead of re-executing.
ALTER TABLE application_commands ADD COLUMN failure_json TEXT;

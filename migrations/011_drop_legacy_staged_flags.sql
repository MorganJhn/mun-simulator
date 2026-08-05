-- Version 11: drop the legacy dual-written staged flags (Phase 9).
-- record_state (added in 006) is authoritative since Phase 6; the stage/staged
-- columns were written in parallel and are now obsolete.
ALTER TABLE invocations DROP COLUMN stage;
ALTER TABLE provider_messages DROP COLUMN staged;
ALTER TABLE context_telemetry DROP COLUMN staged;

-- Version 44: fenced, recoverable projection rebuild leases.
-- A lease owner can flip or abort only its own shadow generation. An expired
-- lease can be taken over after a process crash.
ALTER TABLE stream_projection_state ADD COLUMN rebuild_owner TEXT;
ALTER TABLE stream_projection_state ADD COLUMN rebuild_lease_expires_at TEXT;

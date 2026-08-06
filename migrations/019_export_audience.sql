-- Version 19: export audience authorization metadata.
ALTER TABLE exports ADD COLUMN audience TEXT NOT NULL DEFAULT 'operator_audit' CHECK (audience IN ('public','operator_audit','delegate_private'));
ALTER TABLE exports ADD COLUMN authorized_delegate_id TEXT;
ALTER TABLE exports ADD COLUMN snapshot_step_seq INTEGER;

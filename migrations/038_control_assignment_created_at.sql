-- §corrective S13: delegate_control_assignments is an audit surface but
-- never carried a created_at column — the service view maps one and the API
-- response contract requires it. Backfill the column with a timestamp
-- default; new inserts (which do not name created_at) get it automatically.
ALTER TABLE delegate_control_assignments ADD COLUMN created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

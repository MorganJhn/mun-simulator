-- §remediation 8.4: participation windows carry an authoritative revision.
-- Human submissions echo the revision they were prepared against; a stale
-- echo is a rejected submission, never a validated one.
ALTER TABLE participation_windows
ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;

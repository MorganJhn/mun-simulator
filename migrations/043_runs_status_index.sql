-- Version 43: §17.2 query-plan audit — active-run status index.
--
-- activeRunIds (the coordinator/poller's active-run enumeration) filters
-- runs by status; the runs table had no status index, so every poll
-- scanned the full run table.
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

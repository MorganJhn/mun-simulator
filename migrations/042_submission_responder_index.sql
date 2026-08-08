-- Version 42: §17.2 query-plan audit — run+status responder-set index.
--
-- The responder-set projection (submissionResponderSets) groups a run's
-- LIVE submissions (received/validated/consumed) per opportunity. The
-- existing index idx_submissions_opportunity_status_delegate (migration 031)
-- leads with (run_id, opportunity_id, status, delegate_id), so a run-wide
-- status scan can only use its run_id prefix — every submission of the run
-- is visited. This index serves the run+status access path directly.
CREATE INDEX IF NOT EXISTS idx_submissions_run_status
  ON delegate_action_submissions(run_id, status);

-- §audit PERF-02: the participation-window projection's real lookup shape.
-- Responder sets are grouped per (run, opportunity); the pre-existing index
-- was centered on (run, delegate), making the projection O(windows x
-- submissions) application work plus repeated SQLite reads.
CREATE INDEX IF NOT EXISTS
  idx_submissions_opportunity_status_delegate
ON delegate_action_submissions(run_id, opportunity_id, status, delegate_id);

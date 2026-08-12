-- v2 Task 9: command-state evidence is branch-safe.
--
-- The row id previously omitted branch identity (`<run>_cs_<step>_<hash>`):
-- two branches producing the same state hash at the same branch step
-- collided and INSERT OR IGNORE silently dropped one branch's evidence.
--
-- New ids embed the branch (`<run>_cs_<branch>_<step>_<hash>` — code
-- change), and the branch-aware unique key below makes the idempotency
-- domain explicit: a repeated same-state command on the SAME branch/step
-- deduplicates; equal state on DIFFERENT branches never does.

CREATE UNIQUE INDEX IF NOT EXISTS timeline_command_states_branch_evidence
ON timeline_command_states(run_id, branch_id, branch_step_seq, hash);

-- Version 73: per-delegate preparation activity heartbeat.
--
-- Preparation rounds run tool loops that interleave provider calls (the
-- model "thinks" until it returns the next batch of tool calls) with batch
-- execution. From the outside both look identical — a delegate with no new
-- rows for minutes is indistinguishable from one that is actively working.
--
-- activity_state records the delegate's live loop phase:
--   'idle'      the delegate has no opportunity in flight (settled, skipped,
--               parked, or the run is between rounds)
--   'thinking'  a provider call is in flight — the harness is waiting for
--               the model's next tool call
--   'executing' the model returned a batch and the harness is executing its
--               tool calls
-- activity_updated_at is the heartbeat timestamp; a 'thinking' state much
-- older than the provider timeout is a stalled agent, while 'idle' means the
-- agent has stopped working entirely (deliberately or not).
ALTER TABLE preparation_delegate_states ADD COLUMN activity_state TEXT NOT NULL DEFAULT 'idle' CHECK (activity_state IN ('idle','thinking','executing'));
ALTER TABLE preparation_delegate_states ADD COLUMN activity_updated_at TEXT;

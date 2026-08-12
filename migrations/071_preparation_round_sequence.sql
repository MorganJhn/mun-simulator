-- v2 Task 8 (§10.4): preparation-round ordinals now come from the durable
-- preparation_round namespace; backfill the sequence for existing runs so
-- the next round never collides with a persisted ordinal.
INSERT OR IGNORE INTO run_identity_sequences(run_id,namespace,next_ordinal)
SELECT run_id, 'preparation_round', COALESCE(MAX(ordinal),0)+1 FROM preparation_rounds GROUP BY run_id;

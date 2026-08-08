-- §corrective S7 (§9.4): exactly-one-effective controller assignment is a
-- DATABASE invariant, not just application logic — two processes racing a
-- transition for the same delegate can both read "no effective row" and
-- both insert. The partial unique index makes the second INSERT fail.
--
-- Backfill first: any legacy database holding duplicate effective rows
-- (active/scheduled) keeps only the newest (by effective step, then id);
-- the superseded rows become 'ended' at the takeover step.
UPDATE delegate_control_assignments
SET status = 'ended',
    active_through_step_seq = COALESCE(
      active_through_step_seq,
      (SELECT MAX(newer.active_from_step_seq)
         FROM delegate_control_assignments newer
        WHERE newer.run_id = delegate_control_assignments.run_id
          AND newer.delegate_id = delegate_control_assignments.delegate_id
          AND newer.status IN ('active', 'scheduled'))
    )
WHERE status IN ('active', 'scheduled')
  AND id IN (
    SELECT loser.id
    FROM delegate_control_assignments loser
    JOIN delegate_control_assignments keeper
      ON keeper.run_id = loser.run_id
     AND keeper.delegate_id = loser.delegate_id
     AND keeper.status IN ('active', 'scheduled')
    WHERE loser.status IN ('active', 'scheduled')
      AND (keeper.active_from_step_seq > loser.active_from_step_seq
           OR (keeper.active_from_step_seq = loser.active_from_step_seq
               AND keeper.id > loser.id))
  );

CREATE UNIQUE INDEX uq_delegate_control_effective
  ON delegate_control_assignments(run_id, delegate_id)
  WHERE status IN ('active', 'scheduled');

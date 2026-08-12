-- Version 63: seed identity sequences from durable historical data (§8.3).
--
-- 055 created run_identity_sequences but never backfilled pre-055 runs:
-- a run created before 055 has documents/sessions already allocated by the
-- old count-derived scheme, so a fresh sequence starting at 1 would re-issue
-- ids like `doc_<run>_000001` that already exist.
--
-- Backfill MAX(existing ordinal) per (run, namespace), scanning ALL rows —
-- including rows on inactive/abandoned branches, which must never be reused.
-- Sequences never rewind: existing (post-055) sequence rows only move UP.

INSERT INTO run_identity_sequences(run_id, namespace, next_ordinal)
SELECT run_id, 'committee_document', MAX(CAST(substr(id, -6) AS INTEGER)) + 1
FROM committee_documents
GROUP BY run_id
UNION ALL
SELECT run_id, 'committee_session', MAX(CAST(substr(id, -6) AS INTEGER)) + 1
FROM committee_sessions
GROUP BY run_id
UNION ALL
SELECT run_id, 'deliberation_room', MAX(CAST(substr(id, -6) AS INTEGER)) + 1
FROM deliberation_rooms
GROUP BY run_id
UNION ALL
SELECT run_id, 'draft_resolution_question', MAX(CAST(substr(substr(id, instr(id, '_ses_') + 5), 1, 3) AS INTEGER)) + 1
FROM draft_resolution_questions
GROUP BY run_id
ON CONFLICT(run_id, namespace) DO UPDATE SET next_ordinal = MAX(run_identity_sequences.next_ordinal, excluded.next_ordinal);

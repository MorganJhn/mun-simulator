-- §remediation Part VI: migration 021's JS backfill stamped every legacy
-- motion with the FIRST legacy row's run created_at. This repairs only rows
-- that came from the legacy `motions` table (native motions_v2 ids never
-- collide with legacy ids): each row gets its OWN run's created_at.
-- Native motions_v2 rows without a corresponding legacy row are untouched.
UPDATE motions_v2
SET created_at = (
  SELECT runs.created_at
  FROM motions
  JOIN runs ON runs.id = motions.run_id
  WHERE motions.id = motions_v2.id
    AND runs.created_at IS NOT NULL
)
WHERE EXISTS (
  SELECT 1
  FROM motions
  WHERE motions.id = motions_v2.id
);

-- v2 Task 1 (migration 067): durable document revision allocator.
--
-- Revision numbers are durable identities: they are never reused after
-- rollback, never derived from a branch head (`branchHead.currentRevision+1`),
-- and never re-derived from MAX(revision)+1 as the allocation itself.
--
-- document_revision_sequences is the single collision-safe allocation point,
-- keyed per document. next_revision is bumped atomically via UPDATE..RETURNING
-- (the same pattern as memory_revision_sequences, §timeline-064).

CREATE TABLE document_revision_sequences (
  document_id TEXT PRIMARY KEY REFERENCES committee_documents(id),
  next_revision INTEGER NOT NULL CHECK (next_revision >= 0)
);

-- Backfill from ALL historical revisions (bootstrap only; the runtime
-- allocator never queries MAX as its allocation step).
INSERT OR IGNORE INTO document_revision_sequences(document_id, next_revision)
SELECT document_id, COALESCE(MAX(revision), -1) + 1
FROM committee_document_revisions
GROUP BY document_id;

-- Enforce the identity contract at the database level: a revision number can
-- never be written twice for one document, whatever code path tries.
CREATE UNIQUE INDEX IF NOT EXISTS committee_document_revisions_document_revision
  ON committee_document_revisions(document_id, revision);

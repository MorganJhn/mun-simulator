-- v2 Task 6: repair migration 065's backfill for runs already forked at
-- upgrade time.
--
-- 065 copied the legacy committee_documents mirror into the ROOT branch
-- unconditionally. But the mirror is a compatibility cache written by the
-- LAST writer — on a forked run it reflects the ACTIVE branch's live state,
-- not root state. 065 therefore fabricated active-fork state onto root and
-- left the active branch with only (possibly stale/absent) checkpoint
-- evidence.
--
-- This migration:
--   1. identifies root head/role rows that are 065 mirror copies (their
--      updated_at equals the mirror's updated_at) on runs with fork history,
--   2. removes them from root and re-creates them on the ACTIVE branch
--      (the mirror is the live active state — v2 §8),
--   3. rebuilds root heads/roles ONLY from immutable root checkpoint
--      evidence, leaving root state absent where it cannot be proven.
--
-- Never fabricate historical branch state from the active mirror.

-- Heads: mirror-derived root rows -> active branch.
CREATE TEMP TABLE _068_mirror_heads(run_id TEXT, document_id TEXT);
INSERT INTO _068_mirror_heads
SELECT h.run_id, h.document_id
FROM committee_document_branch_heads h
JOIN committee_documents d ON d.id = h.document_id AND d.run_id = h.run_id
JOIN run_timeline_branches rb ON rb.run_id = h.run_id AND rb.parent_branch_id IS NULL AND rb.id = h.branch_id
WHERE h.updated_at = d.updated_at
  AND (SELECT COUNT(*) FROM run_timeline_branches b2 WHERE b2.run_id = h.run_id) > 1;

DELETE FROM committee_document_branch_heads
WHERE rowid IN (
  SELECT h.rowid
  FROM committee_document_branch_heads h
  JOIN _068_mirror_heads t ON t.run_id = h.run_id AND t.document_id = h.document_id
  JOIN run_timeline_branches rb ON rb.run_id = h.run_id AND rb.parent_branch_id IS NULL AND rb.id = h.branch_id
);

INSERT OR REPLACE INTO committee_document_branch_heads(run_id, branch_id, document_id, status, edit_mode, title, topic, current_revision, submitted_revision, submitted_content_hash, submitted_step_id, reviewed_step_id, approved_step_id, rejection_code, rejection_summary, assigned_symbol, updated_at)
SELECT d.run_id, u.active_branch_id, d.id, d.status, d.edit_mode, d.title, d.topic, d.current_revision,
       d.submitted_revision, d.submitted_content_hash, d.submitted_step_id, d.reviewed_step_id,
       d.approved_step_id, d.rejection_code, d.rejection_summary, d.assigned_symbol, d.updated_at
FROM _068_mirror_heads t
JOIN committee_documents d ON d.id = t.document_id AND d.run_id = t.run_id
JOIN runs u ON u.id = t.run_id;

DROP TABLE _068_mirror_heads;

-- Roles: mirror-derived root rows -> active branch.
CREATE TEMP TABLE _068_mirror_roles(run_id TEXT, document_id TEXT, delegate_id TEXT, role TEXT, created_at TEXT);
INSERT INTO _068_mirror_roles
SELECT r.run_id, r.document_id, r.delegate_id, r.role, r.created_at
FROM committee_document_branch_roles r
JOIN run_timeline_branches rb ON rb.run_id = r.run_id AND rb.parent_branch_id IS NULL AND rb.id = r.branch_id
WHERE (SELECT COUNT(*) FROM run_timeline_branches b2 WHERE b2.run_id = r.run_id) > 1;

DELETE FROM committee_document_branch_roles
WHERE rowid IN (
  SELECT r.rowid
  FROM committee_document_branch_roles r
  JOIN _068_mirror_roles t ON t.run_id = r.run_id AND t.document_id = r.document_id AND t.delegate_id = r.delegate_id AND t.role = r.role
  JOIN run_timeline_branches rb ON rb.run_id = r.run_id AND rb.parent_branch_id IS NULL AND rb.id = r.branch_id
);

INSERT OR REPLACE INTO committee_document_branch_roles(run_id, branch_id, document_id, delegate_id, role, created_at)
SELECT r.run_id, u.active_branch_id, r.document_id, r.delegate_id, r.role, r.created_at
FROM _068_mirror_roles r
JOIN runs u ON u.id = r.run_id;

DROP TABLE _068_mirror_roles;

-- Root heads from immutable root checkpoint evidence only (newest per run).
INSERT INTO committee_document_branch_heads(run_id, branch_id, document_id, status, edit_mode, title, topic, current_revision, submitted_revision, submitted_content_hash, submitted_step_id, reviewed_step_id, approved_step_id, rejection_code, rejection_summary, assigned_symbol, updated_at)
SELECT cp.run_id, cp.branch_id, doc.value ->> 'id',
       COALESCE(doc.value ->> 'status', 'draft'),
       COALESCE(doc.value ->> 'editMode', 'editable'),
       COALESCE(doc.value ->> 'title', ''),
       COALESCE(doc.value ->> 'topic', ''),
       COALESCE(CAST(doc.value ->> 'currentRevision' AS INTEGER), 0),
       CAST(doc.value ->> 'submittedRevision' AS INTEGER),
       doc.value ->> 'submittedContentHash',
       doc.value ->> 'submittedStepId',
       doc.value ->> 'reviewedStepId',
       doc.value ->> 'approvedStepId',
       doc.value ->> 'rejectionCode',
       doc.value ->> 'rejectionSummary',
       doc.value ->> 'assignedSymbol',
       cp.created_at
FROM (
  SELECT c.id, c.run_id, c.branch_id, c.created_at, c.manifest_json,
         ROW_NUMBER() OVER (PARTITION BY c.branch_id ORDER BY c.step_seq DESC) AS position
  FROM run_phase_checkpoints c
  JOIN run_timeline_branches b ON b.id = c.branch_id AND b.parent_branch_id IS NULL
) cp
JOIN json_each(json_extract(cp.manifest_json, '$.artifactHeads.documents')) doc
ON 1 = 1
WHERE cp.position = 1
  AND NOT EXISTS (SELECT 1 FROM committee_document_branch_heads h
                  WHERE h.run_id = cp.run_id AND h.branch_id = cp.branch_id AND h.document_id = doc.value ->> 'id');

-- Root roles from immutable root checkpoint evidence only.
INSERT INTO committee_document_branch_roles(run_id, branch_id, document_id, delegate_id, role, created_at)
SELECT cp.run_id, cp.branch_id, doc.value ->> 'documentId', doc.value ->> 'delegateId', doc.value ->> 'role', cp.created_at
FROM (
  SELECT c.id, c.run_id, c.branch_id, c.created_at, c.manifest_json,
         ROW_NUMBER() OVER (PARTITION BY c.branch_id ORDER BY c.step_seq DESC) AS position
  FROM run_phase_checkpoints c
  JOIN run_timeline_branches b ON b.id = c.branch_id AND b.parent_branch_id IS NULL
) cp
JOIN json_each(json_extract(cp.manifest_json, '$.artifactHeads.roles')) doc
ON 1 = 1
WHERE cp.position = 1
  AND NOT EXISTS (SELECT 1 FROM committee_document_branch_roles r
                  WHERE r.run_id = cp.run_id AND r.branch_id = cp.branch_id AND r.document_id = doc.value ->> 'documentId'
                    AND r.delegate_id = doc.value ->> 'delegateId' AND r.role = doc.value ->> 'role');

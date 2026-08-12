-- §timeline-064 Task 3: branch-owned document heads and roles.
-- committee_documents remains the identity/existence row (immutable shared
-- identity + creation lineage). All mutable workflow state (status,
-- edit_mode, title, topic, current revision, submission/review/approval
-- pointers, rejection, assigned symbol) is BRANCH state; roles are branch
-- state. Rollback never rewrites old-branch head/role rows.

CREATE TABLE committee_document_branch_heads (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  document_id TEXT NOT NULL REFERENCES committee_documents(id),
  status TEXT NOT NULL,
  edit_mode TEXT NOT NULL,
  title TEXT NOT NULL,
  topic TEXT NOT NULL,
  current_revision INTEGER NOT NULL,
  submitted_revision INTEGER,
  submitted_content_hash TEXT,
  submitted_step_id TEXT REFERENCES resolution_steps(id),
  reviewed_step_id TEXT REFERENCES resolution_steps(id),
  approved_step_id TEXT REFERENCES resolution_steps(id),
  rejection_code TEXT,
  rejection_summary TEXT,
  assigned_symbol TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, branch_id, document_id)
);

CREATE INDEX committee_document_branch_heads_branch
ON committee_document_branch_heads(run_id, branch_id);

CREATE TABLE committee_document_branch_roles (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  document_id TEXT NOT NULL REFERENCES committee_documents(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, branch_id, document_id, delegate_id, role)
);

CREATE INDEX committee_document_branch_roles_branch
ON committee_document_branch_roles(run_id, branch_id);

-- Backfill heads. Root branches: provable from the legacy committee_documents
-- mirror (the run-global head when no fork existed). Forked branches: the
-- newest checkpoint's artifactHeads.documents is immutable evidence of that
-- branch's head at its fork; if no checkpoint evidence exists, the head is
-- left ABSENT rather than fabricated from the current active mirror.
INSERT INTO committee_document_branch_heads(run_id, branch_id, document_id, status, edit_mode, title, topic, current_revision, submitted_revision, submitted_content_hash, submitted_step_id, reviewed_step_id, approved_step_id, rejection_code, rejection_summary, assigned_symbol, updated_at)
SELECT d.run_id, b.id, d.id, d.status, d.edit_mode, d.title, d.topic, d.current_revision,
       d.submitted_revision, d.submitted_content_hash, d.submitted_step_id, d.reviewed_step_id,
       d.approved_step_id, d.rejection_code, d.rejection_summary, d.assigned_symbol, d.updated_at
FROM committee_documents d
JOIN run_timeline_branches b ON b.run_id = d.run_id AND b.parent_branch_id IS NULL
WHERE NOT EXISTS (SELECT 1 FROM committee_document_branch_heads h WHERE h.run_id = d.run_id AND h.branch_id = b.id AND h.document_id = d.id);

-- Forked branches from checkpoint manifests (newest checkpoint per branch).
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
  JOIN run_timeline_branches b ON b.id = c.branch_id AND b.parent_branch_id IS NOT NULL
) cp
JOIN json_each(json_extract(cp.manifest_json, '$.artifactHeads.documents')) doc
ON 1 = 1
WHERE cp.position = 1;

-- Backfill roles. Root branches from the legacy mirror; forked branches from
-- the same checkpoint evidence.
INSERT INTO committee_document_branch_roles(run_id, branch_id, document_id, delegate_id, role, created_at)
SELECT d.run_id, b.id, r.document_id, r.delegate_id, r.role, r.created_at
FROM committee_document_roles r
JOIN committee_documents d ON d.id = r.document_id
JOIN run_timeline_branches b ON b.run_id = d.run_id AND b.parent_branch_id IS NULL
WHERE NOT EXISTS (SELECT 1 FROM committee_document_branch_roles br WHERE br.run_id = d.run_id AND br.branch_id = b.id AND br.document_id = r.document_id AND br.delegate_id = r.delegate_id AND br.role = r.role);

INSERT INTO committee_document_branch_roles(run_id, branch_id, document_id, delegate_id, role, created_at)
SELECT cp.run_id, cp.branch_id, doc.value ->> 'documentId', doc.value ->> 'delegateId', doc.value ->> 'role', cp.created_at
FROM (
  SELECT c.id, c.run_id, c.branch_id, c.created_at, c.manifest_json,
         ROW_NUMBER() OVER (PARTITION BY c.branch_id ORDER BY c.step_seq DESC) AS position
  FROM run_phase_checkpoints c
  JOIN run_timeline_branches b ON b.id = c.branch_id AND b.parent_branch_id IS NOT NULL
) cp
JOIN json_each(json_extract(cp.manifest_json, '$.artifactHeads.roles')) doc
ON 1 = 1
WHERE cp.position = 1;

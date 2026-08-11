-- Version 47: reusable document templates and immutable per-run snapshots.

CREATE TABLE IF NOT EXISTS document_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  document_type TEXT NOT NULL,
  description TEXT NOT NULL,
  version INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  definition_hash TEXT NOT NULL,
  built_in INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (version >= 1),
  CHECK (built_in IN (0, 1))
);

CREATE INDEX IF NOT EXISTS document_templates_type
ON document_templates(document_type, name, id);

CREATE TABLE IF NOT EXISTS run_document_template_snapshots (
  run_id TEXT NOT NULL REFERENCES runs(id),
  document_type TEXT NOT NULL,
  template_id TEXT NOT NULL,
  template_name TEXT NOT NULL,
  template_version INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  definition_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, document_type),
  CHECK (template_version >= 1)
);

CREATE INDEX IF NOT EXISTS run_document_template_snapshots_template
ON run_document_template_snapshots(template_id, run_id);


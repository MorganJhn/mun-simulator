import { randomUUID } from 'node:crypto';
import {
  BUILT_IN_DOCUMENT_TEMPLATES,
  CORE_DOCUMENT_TYPES,
  definitionHash,
  templateAgentContract,
  type DocumentTemplateDefinition,
  type DocumentTemplateView,
  type RunDocumentTemplateSnapshot,
} from '../../domain/src/document-templates.js';
import { now } from './database.js';
import type { Sqlite } from './repositories.js';

export type DocumentTemplateInput = {
  name: string;
  documentType: string;
  description: string;
  definition: DocumentTemplateDefinition;
};

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function validateDefinition(definition: DocumentTemplateDefinition): void {
  if (definition.schemaVersion !== 1) throw codedError('Only document template schema version 1 is supported.', 'invalid_document_template');
  if (definition.blocks.length === 0 || definition.blocks.length > 64) throw codedError('A document template needs between 1 and 64 blocks.', 'invalid_document_template');
  const ids = new Set<string>();
  for (const item of definition.blocks) {
    if (!/^[A-Za-z0-9_-]{1,96}$/.test(item.id)) throw codedError(`Template block id '${item.id}' is invalid.`, 'invalid_document_template');
    if (ids.has(item.id)) throw codedError(`Template block id '${item.id}' is duplicated.`, 'invalid_document_template');
    ids.add(item.id);
    if (!item.label.trim()) throw codedError(`Template block '${item.id}' needs a label.`, 'invalid_document_template');
  }
}

function rowToTemplate(row: Record<string, unknown>): DocumentTemplateView {
  return {
    id: String(row.id),
    name: String(row.name),
    documentType: String(row.document_type),
    description: String(row.description),
    version: Number(row.version),
    definition: JSON.parse(String(row.definition_json)) as DocumentTemplateDefinition,
    definitionHash: String(row.definition_hash),
    builtIn: Number(row.built_in) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToSnapshot(row: Record<string, unknown>): RunDocumentTemplateSnapshot {
  return {
    runId: String(row.run_id),
    documentType: String(row.document_type),
    templateId: String(row.template_id),
    templateName: String(row.template_name),
    templateVersion: Number(row.template_version),
    definition: JSON.parse(String(row.definition_json)) as DocumentTemplateDefinition,
    definitionHash: String(row.definition_hash),
    createdAt: String(row.created_at),
  };
}

export class DocumentTemplateRepository {
  constructor(private readonly db: Sqlite) {
    this.seedBuiltIns();
    this.backfillExistingRuns();
  }

  private backfillExistingRuns(): void {
    const runs = this.db.prepare('SELECT id FROM runs ORDER BY created_at').all() as Array<{ id: string }>;
    for (const run of runs) this.snapshotForRun(run.id);
  }

  private seedBuiltIns(): void {
    const timestamp = now();
    const insert = this.db.prepare('INSERT OR IGNORE INTO document_templates(id,name,document_type,description,version,definition_json,definition_hash,built_in,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
    for (const template of BUILT_IN_DOCUMENT_TEMPLATES) {
      insert.run(template.id, template.name, template.documentType, template.description, template.version, JSON.stringify(template.definition), definitionHash(template.definition), 1, timestamp, timestamp);
    }
  }

  list(): DocumentTemplateView[] {
    return (this.db.prepare('SELECT * FROM document_templates ORDER BY document_type,built_in DESC,name,id').all() as Array<Record<string, unknown>>).map(rowToTemplate);
  }

  get(id: string): DocumentTemplateView | undefined {
    const row = this.db.prepare('SELECT * FROM document_templates WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToTemplate(row) : undefined;
  }

  create(input: DocumentTemplateInput): DocumentTemplateView {
    validateDefinition(input.definition);
    if (!/^[a-z][a-z0-9_]*$/.test(input.documentType)) throw codedError('Document type keys use lowercase snake_case.', 'invalid_document_template');
    const id = `tpl_${randomUUID().replaceAll('-', '')}`;
    const timestamp = now();
    this.db.prepare('INSERT INTO document_templates(id,name,document_type,description,version,definition_json,definition_hash,built_in,created_at,updated_at) VALUES(?,?,?,?,1,?,?,0,?,?)')
      .run(id, input.name.trim(), input.documentType, input.description.trim(), JSON.stringify(input.definition), definitionHash(input.definition), timestamp, timestamp);
    return this.get(id)!;
  }

  update(id: string, input: DocumentTemplateInput): DocumentTemplateView {
    validateDefinition(input.definition);
    const current = this.get(id);
    if (!current) throw codedError('Document template not found.', 'not_found');
    if (!/^[a-z][a-z0-9_]*$/.test(input.documentType)) throw codedError('Document type keys use lowercase snake_case.', 'invalid_document_template');
    const timestamp = now();
    this.db.prepare('UPDATE document_templates SET name=?,document_type=?,description=?,version=version+1,definition_json=?,definition_hash=?,updated_at=? WHERE id=?')
      .run(input.name.trim(), input.documentType, input.description.trim(), JSON.stringify(input.definition), definitionHash(input.definition), timestamp, id);
    return this.get(id)!;
  }

  delete(id: string): void {
    const current = this.get(id);
    if (!current) throw codedError('Document template not found.', 'not_found');
    if (current.builtIn) throw codedError('Built-in templates cannot be deleted.', 'document_template_builtin');
    this.db.prepare('DELETE FROM document_templates WHERE id=?').run(id);
  }

  snapshotForRun(runId: string, selections: Record<string, string> = {}): RunDocumentTemplateSnapshot[] {
    const timestamp = now();
    const insert = this.db.prepare('INSERT OR IGNORE INTO run_document_template_snapshots(run_id,document_type,template_id,template_name,template_version,definition_json,definition_hash,created_at) VALUES(?,?,?,?,?,?,?,?)');
    for (const documentType of CORE_DOCUMENT_TYPES) {
      const selectedId = selections[documentType];
      const selected = selectedId ? this.get(selectedId) : this.list().find((item) => item.documentType === documentType && item.builtIn);
      if (!selected) throw codedError(`No template is available for ${documentType}.`, 'document_template_missing');
      if (selected.documentType !== documentType) throw codedError(`Template ${selected.id} is for ${selected.documentType}, not ${documentType}.`, 'document_template_type_mismatch');
      insert.run(runId, documentType, selected.id, selected.name, selected.version, JSON.stringify(selected.definition), selected.definitionHash, timestamp);
    }
    return this.snapshots(runId);
  }

  snapshots(runId: string): RunDocumentTemplateSnapshot[] {
    return (this.db.prepare('SELECT * FROM run_document_template_snapshots WHERE run_id=? ORDER BY document_type').all(runId) as Array<Record<string, unknown>>).map(rowToSnapshot);
  }

  snapshot(runId: string, documentType: string): RunDocumentTemplateSnapshot | undefined {
    const row = this.db.prepare('SELECT * FROM run_document_template_snapshots WHERE run_id=? AND document_type=?').get(runId, documentType) as Record<string, unknown> | undefined;
    return row ? rowToSnapshot(row) : undefined;
  }

  agentContracts(runId: string): Array<Record<string, unknown>> {
    return this.snapshots(runId).map(templateAgentContract);
  }
}

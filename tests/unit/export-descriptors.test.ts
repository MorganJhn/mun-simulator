/**
 * §35/§44 focused unit tests for the persistence-owned export descriptor
 * registry: every descriptor names an existing table, a TOTAL order that
 * ends in a unique key, and a valid run-scoping strategy; callers can only
 * reference descriptors by key and can never supply ad hoc order columns.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EXPORT_TABLES, HarnessDatabase, type ExportTableKey } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/engine/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';

interface TableInfo {
  columns: string[];
  /** Declared unique keys as ordered column lists (PK first). */
  uniqueKeys: string[][];
}

function migrationTables(): Map<string, TableInfo> {
  const store = new HarnessDatabase(join(mkdtempSync(join(tmpdir(), 'mun-export-desc-')), 'db.sqlite'));
  const rows = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
  const tables = new Map<string, TableInfo>();
  for (const row of rows) {
    const cols = store.db.prepare(`PRAGMA table_info(${row.name})`).all() as Array<{ name: string; pk: number }>;
    const pk = cols.filter((col) => col.pk > 0).sort((a, b) => a.pk - b.pk).map((col) => col.name);
    const uniqueKeys: string[][] = pk.length > 0 ? [pk] : [];
    const sql = (store.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(row.name) as { sql: string } | undefined)?.sql ?? '';
    for (const match of sql.matchAll(/UNIQUE\s*\(([^)]+)\)/g)) {
      uniqueKeys.push(match[1]!.split(',').map((c) => c.trim().replace(/"/g, '')));
    }
    tables.set(row.name, { columns: cols.map((col) => col.name), uniqueKeys });
  }
  return tables;
}

describe('export descriptor registry', () => {
  const tables = migrationTables();

  it('every descriptor references an existing table with a declared scope and record type', () => {
    for (const [key, descriptor] of Object.entries(EXPORT_TABLES)) {
      const info = tables.get(descriptor.table);
      expect(info, `${key}: table ${descriptor.table} exists`).toBeDefined();
      expect(descriptor.recordType.length).toBeGreaterThan(0);
      expect(descriptor.orderBy.length).toBeGreaterThan(0);
      if (descriptor.scope.type === 'direct_run_id') {
        expect(info!.columns.includes(descriptor.scope.runIdColumn), `${key}: has ${descriptor.scope.runIdColumn}`).toBe(true);
      } else {
        const parent = tables.get(descriptor.scope.parentTable);
        expect(parent, `${key}: parent table exists`).toBeDefined();
        expect(parent!.columns.includes(descriptor.scope.parentRunIdColumn), `${key}: parent has ${descriptor.scope.parentRunIdColumn}`).toBe(true);
      }
    }
  });

  it('every orderBy column exists on the table', () => {
    for (const [key, descriptor] of Object.entries(EXPORT_TABLES)) {
      for (const column of descriptor.orderBy) {
        expect(tables.get(descriptor.table)!.columns.includes(column), `${key}: order column ${column} exists`).toBe(true);
      }
    }
  });

  it('every orderBy is a total order: its tail is a declared unique key (allowing the run-scoping column to be dropped)', () => {
    for (const [key, descriptor] of Object.entries(EXPORT_TABLES)) {
      const order = descriptor.orderBy;
      const uniqueKeys = tables.get(descriptor.table)!.uniqueKeys;
      const scopeColumn = descriptor.scope.type === 'direct_run_id' ? descriptor.scope.runIdColumn : undefined;
      const isTotal = uniqueKeys.some((k) => {
        const candidates = [k];
        // The export filters run_id first; a composite key of the form
        // (run_id, ...) is total once the leading scope column is dropped.
        if (scopeColumn !== undefined && k[0] === scopeColumn) candidates.push(k.slice(1));
        return candidates.some((key) => {
          // The key may be any contiguous TAIL of the orderBy: leading
          // non-unique sort columns (e.g. created_at) are harmless because
          // the key suffix breaks every tie.
          if (key.length > order.length) return false;
          const tail = order.slice(order.length - key.length);
          return key.every((column, index) => tail[index] === column);
        });
      });
      expect(isTotal, `${key}: orderBy ${order.join(', ')} is a total order`).toBe(true);
    }
  });

  it('tableRows rejects an unknown descriptor key with a controlled error', () => {
    const store = new HarnessDatabase(join(mkdtempSync(join(tmpdir(), 'mun-export-unknown-')), 'db.sqlite'));
    expect(() => (store as unknown as { tableRows(runId: string, key: string): unknown[] }).tableRows('run_x', 'madeUpTable' as ExportTableKey)).toThrow();
    store.close();
  });

  it('a public export omits the private Phase-7 tables while the audit export includes them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-export-public-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'motion-matrix', seed: 'export-audience', mode: 'mock', mockProfile: 'no_action' });
    // A committed step anchors the direct note.
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
    await leasedAdvance(store, engine, run.id);
    const delegateId = app.store.delegates(run.id)[0]!.id;
    // Private substrate: an assignment, a submission, and a direct note.
    app.assignDelegateController(run.id, delegateId, 'human', 'principal-1');
    app.delegateControl(run.id).openWindow(run.id, 'motion_intent', 'all_required', null, run.stepSeq);
    const actor = app.delegateActorFor(run.id, delegateId, 'principal-1');
    app.submitDelegateAction(run.id, actor, {
      opportunityId: `win_${run.id}_motion_intent_${run.stepSeq}`, delegateId, actionType: 'motion_intent', payload: { motionType: 'moderated_caucus' },
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1,
      commandId: 'sub-audience',
    });
    app.delegateControl(run.id).openWindow(run.id, 'procedural_vote', 'all_required', null, run.stepSeq);
    const note = app.sendDirectNote(run.id, { senderDelegateId: delegateId, recipientKind: 'delegate', recipientJson: `{"delegateId":"${delegateId}"}`, text: 'Private coordination note.' });
    expect(note).toBeDefined();

    const publicExport = app.createExports(run.id, join(root, 'exports'), 'public');
    const auditExport = app.createExports(run.id, join(root, 'exports'), 'operator_audit');
    const readTrace = (directory: string) => readFileSync(join(directory, 'trace.jsonl'), 'utf8');
    const publicTrace = readTrace(publicExport.directory);
    const auditTrace = readTrace(auditExport.directory);
    expect(publicTrace).not.toContain('delegate_message');
    expect(publicTrace).not.toContain('delegate_control_assignment');
    expect(publicTrace).not.toContain('delegate_action_submission');
    expect(publicTrace).not.toContain('Private coordination note');
    expect(publicTrace).not.toContain('principal-1');
    expect(auditTrace).toContain('delegate_message');
    expect(auditTrace).toContain('delegate_control_assignment');
    expect(auditTrace).toContain('delegate_action_submission');
    const audiences = store.db.prepare("SELECT DISTINCT audience FROM exports WHERE run_id=?").all(run.id) as Array<{ audience: string }>;
    expect(audiences.map((row) => row.audience).sort()).toEqual(['operator_audit', 'public']);
    store.close();
  });

  it('the public tableRows surface accepts only descriptor keys, never raw SQL identifiers', () => {
    const store = new HarnessDatabase(join(mkdtempSync(join(tmpdir(), 'mun-export-keys-')), 'db.sqlite'));
    const tableRows = store.tableRows.bind(store) as (runId: string, key: unknown) => unknown[];
    expect(() => tableRows('run_x', ['created_step_seq', 'id'])).toThrow();
    expect(() => tableRows('run_x', 'deliberation_rooms; DROP TABLE runs')).toThrow();
    expect(() => tableRows('run_x', 'provider_messages')).toThrow();
    expect(Array.isArray(tableRows('run_x', 'resolutionSteps'))).toBe(true);
    store.close();
  });
});

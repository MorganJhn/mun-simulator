/**
 * §35/§44 focused unit tests for the persistence-owned export descriptor
 * registry: every descriptor names an existing table, a TOTAL order that
 * ends in a unique key, and a valid run-scoping strategy; callers can only
 * reference descriptors by key and can never supply ad hoc order columns.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXPORT_TABLES, HarnessDatabase, type ExportTableKey } from '../../packages/persistence/src/index.js';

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

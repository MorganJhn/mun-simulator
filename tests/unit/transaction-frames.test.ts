/**
 * §Phase C — transaction / afterCommit frame semantics.
 *
 * The persistence kernel must have three separated phases: (1) transaction
 * body, (2) SQLite COMMIT, (3) post-commit publication. A failure in phase 3
 * must never be reported as a transaction failure and must never corrupt
 * transaction bookkeeping. Nested transactions (savepoints) merge callbacks
 * on success and discard them on rollback.
 *
 * Tests (spec §16):
 *   A — callback throws after commit: row exists, bookkeeping stays valid.
 *   B — nested callback survives a successful inner transaction, in order A,B,C.
 *   C — rolled-back nested callback is discarded (A,C only).
 *   D — outer rollback publishes nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import { SqliteDatabaseKernel } from '../../packages/persistence/src/database.js';

function freshKernel(): SqliteDatabaseKernel {
  return new SqliteDatabaseKernel(':memory:');
}

describe('transaction post-commit frame semantics (§Phase C)', () => {
  it('Test A: a throwing afterCommit callback does not corrupt the committed transaction', () => {
    const kernel = freshKernel();
    try {
      const seen: string[] = [];
      // The transaction inserts a row and schedules a callback that throws.
      expect(() =>
        kernel.transaction(() => {
          kernel.db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)').run(999001, '2026-01-01T00:00:00.000Z');
          kernel.afterCommit(() => {
            seen.push('first');
            throw new Error('publication exploded');
          });
        }),
      ).not.toThrow();
      // The committed row still exists — phase 3 failure != rollback.
      const row = kernel.db.prepare('SELECT version FROM schema_migrations WHERE version=?').get(999001) as { version: number } | undefined;
      expect(row).toBeDefined();
      expect(seen).toEqual(['first']);
      // Bookkeeping remains valid: the next transaction runs normally and
      // its own callbacks publish.
      const after: string[] = [];
      kernel.transaction(() => {
        kernel.afterCommit(() => after.push('ok'));
      });
      expect(after).toEqual(['ok']);
      // And a later callback throw still cannot corrupt the next transaction.
      kernel.transaction(() => {
        kernel.db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)').run(999002, '2026-01-01T00:00:00.000Z');
        kernel.afterCommit(() => {
          throw new Error('second publication exploded');
        });
      });
      expect(kernel.db.prepare('SELECT version FROM schema_migrations WHERE version=?').get(999002)).toBeDefined();
    } finally {
      kernel.close();
    }
  });

  it('Test A (continue): every callback still runs when one of them throws', () => {
    const kernel = freshKernel();
    try {
      const seen: string[] = [];
      kernel.transaction(() => {
        kernel.afterCommit(() => seen.push('a'));
        kernel.afterCommit(() => {
          throw new Error('boom');
        });
        kernel.afterCommit(() => seen.push('c'));
      });
      expect(seen).toEqual(['a', 'c']);
    } finally {
      kernel.close();
    }
  });

  it('Test B: nested callbacks survive a successful inner transaction in registration order', () => {
    const kernel = freshKernel();
    try {
      const seen: string[] = [];
      kernel.transaction(() => {
        kernel.afterCommit(() => seen.push('A'));
        kernel.transaction(() => {
          kernel.afterCommit(() => seen.push('B'));
        });
        kernel.afterCommit(() => seen.push('C'));
      });
      expect(seen).toEqual(['A', 'B', 'C']);
    } finally {
      kernel.close();
    }
  });

  it('Test B (deep): callbacks of a nested successful transaction inside another nested transaction merge upward', () => {
    const kernel = freshKernel();
    try {
      const seen: string[] = [];
      kernel.transaction(() => {
        kernel.afterCommit(() => seen.push('A'));
        kernel.transaction(() => {
          kernel.afterCommit(() => seen.push('B'));
          kernel.transaction(() => {
            kernel.afterCommit(() => seen.push('C'));
          });
          kernel.afterCommit(() => seen.push('D'));
        });
        kernel.afterCommit(() => seen.push('E'));
      });
      expect(seen).toEqual(['A', 'B', 'C', 'D', 'E']);
    } finally {
      kernel.close();
    }
  });

  it('Test C: a rolled-back nested transaction discards its callbacks', () => {
    const kernel = freshKernel();
    try {
      const seen: string[] = [];
      kernel.transaction(() => {
        kernel.afterCommit(() => seen.push('A'));
        try {
          kernel.transaction(() => {
            kernel.afterCommit(() => seen.push('B'));
            throw new Error('inner rollback');
          });
        } catch {
          // expected
        }
        kernel.afterCommit(() => seen.push('C'));
      });
      expect(seen).toEqual(['A', 'C']);
      // Never B.
      expect(seen).not.toContain('B');
    } finally {
      kernel.close();
    }
  });

  it('Test C (savepoint): the inner rollback also rolls back its WRITES, and the outer commit still works', () => {
    const kernel = freshKernel();
    try {
      kernel.transaction(() => {
        kernel.db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)').run(999003, '2026-01-01T00:00:00.000Z');
        try {
          kernel.transaction(() => {
            kernel.db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)').run(999004, '2026-01-01T00:00:00.000Z');
            kernel.afterCommit(() => {
              throw new Error('must never publish');
            });
            throw new Error('inner rollback');
          });
        } catch {
          // expected
        }
      });
      expect(kernel.db.prepare('SELECT version FROM schema_migrations WHERE version=?').get(999003)).toBeDefined();
      expect(kernel.db.prepare('SELECT version FROM schema_migrations WHERE version=?').get(999004)).toBeUndefined();
    } finally {
      kernel.close();
    }
  });

  it('Test D: outer rollback publishes nothing and resets bookkeeping', () => {
    const kernel = freshKernel();
    try {
      const seen: string[] = [];
      expect(() =>
        kernel.transaction(() => {
          kernel.afterCommit(() => seen.push('A'));
          kernel.transaction(() => {
            kernel.afterCommit(() => seen.push('B'));
          });
          throw new Error('outer rollback');
        }),
      ).toThrow('outer rollback');
      expect(seen).toEqual([]);
      // Bookkeeping is reset: a fresh transaction publishes normally.
      kernel.transaction(() => {
        kernel.afterCommit(() => seen.push('after'));
      });
      expect(seen).toEqual(['after']);
    } finally {
      kernel.close();
    }
  });

  it('afterCommit outside any transaction runs immediately', () => {
    const kernel = freshKernel();
    try {
      const fn = vi.fn();
      kernel.afterCommit(fn);
      expect(fn).toHaveBeenCalledTimes(1);
    } finally {
      kernel.close();
    }
  });
});

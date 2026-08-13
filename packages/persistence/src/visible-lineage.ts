/**
 * §timeline-062: visible-lineage resolution for branch-sensitive current-state
 * reads (Workstream C §6.6 / §6.7 active projection).
 *
 * The ACTIVE projection of a run shows only facts committed on the active
 * lineage: the chain root→active, where each ancestor branch contributes
 * facts committed at or before its fork checkpoint, and the active branch
 * contributes everything committed so far. Audit/history reads (exports,
 * traceSessions, journey views, raw table queries) are untouched and remain
 * the audit projection — never overload one query with hidden filtering.
 *
 * Branch ownership of a committed fact is derived from its owning step
 * (resolution_steps.branch_id, stamped by §timeline-061): every row in the
 * branch-sensitive families carries a step link (committed_step_id,
 * created_step_id, opened_step_id) or a run-global step seq
 * (committed_step_seq, created_step_seq, joined_step_seq, updated_step_seq,
 * linked_at_step_seq). Rows with a NULL step link (human-action effects)
 * cannot be attributed to a branch and stay visible everywhere.
 */
import type { Sqlite } from './repositories.js';

export interface VisibleLineageEntry {
  branchId: string;
  throughStepSeq: number;
}

/** The visible lineage of a run's active branch (see TimelineRepository.visibleLineage).
 * ONE prepared statement (recursive CTE + window) so hot branch-aware reads
 * stay within the §52 bounded-read contract: lineage lookup + the data query,
 * never a per-row scan. */
export function visibleLineageOf(db: Sqlite, runId: string): VisibleLineageEntry[] {
  return db.prepare(`
    WITH RECURSIVE chain(branch_id, parent_branch_id, fork_checkpoint_id, run_step_seq, depth) AS (
      SELECT r.active_branch_id, b.parent_branch_id, b.fork_checkpoint_id, r.step_seq, 0
      FROM runs r JOIN run_timeline_branches b ON b.id = r.active_branch_id
      WHERE r.id = ?
      UNION ALL
      SELECT b.id, b.parent_branch_id, b.fork_checkpoint_id, c.run_step_seq, c.depth + 1
      FROM run_timeline_branches b JOIN chain c ON b.id = c.parent_branch_id
    )
    SELECT c.branch_id AS branchId, COALESCE(f.step_seq, c.run_step_seq) AS throughStepSeq
    FROM (SELECT branch_id, run_step_seq, LAG(fork_checkpoint_id) OVER (ORDER BY depth) AS child_fork_id FROM chain) c
    LEFT JOIN run_phase_checkpoints f ON f.id = c.child_fork_id
  `).all(runId) as VisibleLineageEntry[];
}

/**
 * v2 Task 10: explicit branch-ownership classification. "Legacy global" is
 * an EXPLICIT opt-in for pre-branch data — new branch-sensitive writes must
 * never default to it.
 */
export type BranchOwnership =
  | { kind: 'branch'; branchId: string }
  | { kind: 'step'; committedStepId: string }
  | { kind: 'legacy_global' };

/** SQL predicate (on a resolution_steps alias) selecting steps on the visible lineage. */
export function visibleLineagePredicate(alias: string, lineage: VisibleLineageEntry[]): { sql: string; params: Array<string | number> } {
  const clauses = lineage.map((entry) => `(${alias}.branch_id = ? AND ${alias}.step_seq <= ?)`);
  return { sql: clauses.join(' OR ') || '0 = 1', params: lineage.flatMap((entry) => [entry.branchId, entry.throughStepSeq]) };
}

/** JOIN clause + params linking a row's step-id link column to its owning
 * step, plus the visible-lineage predicate on that step. FAILS CLOSED by
 * default: rows whose step link is NULL are only visible when a legacy
 * callsite explicitly opts in (nullOk=true) with a comment naming the
 * legacy table/data reason. */
export function visibleStepIdJoin(alias: string, rowAlias: string, column: string, lineage: VisibleLineageEntry[], nullOk = false): { join: string; on: string; params: Array<string | number> } {
  const pred = visibleLineagePredicate(alias, lineage);
  const nullClause = nullOk ? ` OR ${rowAlias}.${column} IS NULL` : '';
  return {
    join: `${nullOk ? 'LEFT JOIN' : 'JOIN'} resolution_steps ${alias} ON ${alias}.id = ${rowAlias}.${column}`,
    on: `(${pred.sql}${nullClause})`,
    params: pred.params,
  };
}

/** Same for a run-global step-seq link column (committed_step_seq, created_step_seq, ...). */
export function visibleStepSeqJoin(alias: string, rowAlias: string, column: string, lineage: VisibleLineageEntry[], nullOk = false): { join: string; on: string; params: Array<string | number> } {
  const pred = visibleLineagePredicate(alias, lineage);
  const nullClause = nullOk ? ` OR ${rowAlias}.${column} IS NULL` : '';
  return {
    join: `${nullOk ? 'LEFT JOIN' : 'JOIN'} resolution_steps ${alias} ON ${alias}.run_id = ${rowAlias}.run_id AND ${alias}.step_seq = ${rowAlias}.${column}`,
    on: `(${pred.sql}${nullClause})`,
    params: pred.params,
  };
}

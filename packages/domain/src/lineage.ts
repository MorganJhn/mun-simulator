/**
 * §timeline-061: canonical timeline lineage types.
 *
 * Branch-sensitive persistence methods must accept a lineage (never a bare
 * runId) whenever the answer may differ between branches. The types are
 * intentionally plain data — domain never reaches into persistence.
 */

/** Run-scoped branch identity. */
export interface TimelineLineage {
  runId: string;
  branchId: string;
}

/** Lineage of a committed step on a branch. */
export interface StepLineage extends TimelineLineage {
  stepId: string;
  branchStepSeq: number;
}

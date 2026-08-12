/**
 * §12: the ONE canonical Journey command contract.
 *
 * Every Journey mutation (continue / complete / rollback / voting-slate)
 * deserializes its guard through `parseTimelineGuard` — no route may
 * reconstruct a TimelineGuard by hand.
 *
 * Transport quirk: Fastify's default AJV compiler (coerceTypes merged from
 * its ajv-compiler defaults) empirically coerces a JSON `null` into `''`
 * when the body schema allows `string` as an alternative. Changing the
 * global compiler is not safe (query-param coercion is relied on by the
 * SSE/substream routes, and per-part compilers would require ajv/fast-uri
 * as undeclared dependencies), so the normalization is centralized HERE —
 * the application always receives a valid TimelineGuard, never raw
 * AJV-coerced input.
 */
import type { TimelineGuard } from '../../../packages/application/src/timeline-command-service.js';

export interface JourneyCommandBody {
  commandId: string;
  expectedStepSeq: number;
  expectedPhase: string;
  expectedActiveBranchId: string;
  expectedScheduledSessionInstanceId: string | null;
  checkpointId?: string;
  documentIds?: string[];
}

export const JOURNEY_BODY_SCHEMA = {
  type: 'object',
  properties: {
    commandId: { type: 'string' },
    expectedStepSeq: { type: 'integer', minimum: 0 },
    expectedPhase: { type: 'string' },
    expectedActiveBranchId: { type: 'string' },
    expectedScheduledSessionInstanceId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
  required: ['commandId', 'expectedStepSeq', 'expectedPhase', 'expectedActiveBranchId', 'expectedScheduledSessionInstanceId'],
  additionalProperties: false,
} as const;

/** §12: normalize transport quirks exactly once at the API boundary. */
export function parseTimelineGuard(body: unknown): TimelineGuard {
  const input = body as Record<string, unknown>;
  const scheduled = input.expectedScheduledSessionInstanceId;
  return {
    expectedStepSeq: input.expectedStepSeq as number,
    expectedPhase: input.expectedPhase as TimelineGuard['expectedPhase'],
    expectedActiveBranchId: input.expectedActiveBranchId as string,
    // JSON null AND the AJV-coerced '' spelling both mean "no scheduled
    // session" — one canonical representation downstream.
    expectedScheduledSessionInstanceId: scheduled === null || scheduled === undefined || scheduled === '' ? null : String(scheduled),
  };
}

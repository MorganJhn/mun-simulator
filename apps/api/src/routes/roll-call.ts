import type { FastifyInstance } from 'fastify';
import { requireDelegateGrant } from '../../../../packages/application/src/visibility.js';
import { appError } from '../../../../packages/application/src/errors.js';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import type { RouteContext } from './context.js';

/** Identity for delegate-class routes is grant-derived, never body-supplied:
 * a delegate principal must hold a grant for the acting delegate
 * (submit_action), the operator impersonates via X-MUN-Delegate.
 * §remediation 6 — same rule as the v2 submissions route; the legacy
 * body-delegate fallback was a cross-delegate forgery hole. Kept local to
 * these two route files rather than promoted into RouteContext until a
 * third caller exists. */
function resolveActingDelegate(request: { id: string; headers: Record<string, unknown> }, runId: string, ctx: RouteContext): string {
  const principal = ctx.principalFrom(request);
  if (principal === null) throw appError('Authentication is required to act as a delegate.', 'principal_required');
  const header = request.headers['x-mun-delegate'];
  if (typeof header !== 'string' || !header.trim()) {
    if (principal.kind === 'operator') throw appError('Provide the X-MUN-Delegate header to act as a delegate.', 'invalid_request');
    throw appError('The principal has no delegate-control grant for the represented delegate.', 'delegate_control_forbidden');
  }
  const delegateId = ctx.representedDelegate(request, runId);
  if (delegateId === undefined) throw appError('The principal has no delegate-control grant for the represented delegate.', 'delegate_control_forbidden');
  requireDelegateGrant(principal, runId, delegateId, 'submit_action');
  return delegateId;
}

export function registerRollCallRoutes(server: FastifyInstance, app: HarnessApplication, _ctx: RouteContext) {
  const RollCallParamsSchema = { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'], additionalProperties: false };
  const ResponsesBodySchema = { type: 'object', properties: { attendance_type_id: { type: 'string', minLength: 1 } }, required: ['attendance_type_id'], additionalProperties: false };

  server.get('/api/v1/runs/:runId/roll-call', { config: { securityClass: 'delegate' }, schema: { params: RollCallParamsSchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const branch = app.store.timelines.activeBranch(runId);
    const instanceId = branch ? (app.store.timelines.activeScheduledSession(runId, branch.id)?.id ?? null) : null;
    return app.rollCall.overview(runId, instanceId);
  });

  server.post('/api/v1/runs/:runId/roll-call/responses', { config: { securityClass: 'delegate' }, schema: { params: RollCallParamsSchema, body: ResponsesBodySchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const body = request.body as { attendance_type_id: string };
    // §remediation 6: identity is grant-derived, never body-supplied.
    const delegateId = resolveActingDelegate(request as unknown as { id: string; headers: Record<string, unknown> }, runId, _ctx);
    app.rollCall.submit(runId, delegateId, body.attendance_type_id);
    // ponytail: last attendance auto-closes and wakes coordinator -> roll_call.closed -> gsl; covers every delegate caller via this shared route
    try {
      const b2 = app.store.timelines.activeBranch(runId);
      const iid2 = b2 ? (app.store.timelines.activeScheduledSession(runId, b2.id)?.id ?? null) : null;
      if (app.rollCall.canClose(runId, iid2)) {
        const r2 = app.store.getRun(runId);
        const sid2 = `${runId}_step_${String((r2?.stepSeq ?? 0) + 1).padStart(6, '0')}`;
        app.rollCall.close(runId, iid2, sid2);
        try { app.applyControl(runId, 'play_next'); } catch {}
      }
    } catch {}
    return { ok: true };
  });

  server.post('/api/v1/runs/:runId/roll-call/close', { config: { securityClass: 'operator' }, schema: { params: RollCallParamsSchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const branch = app.store.timelines.activeBranch(runId);
    const instanceId = branch ? (app.store.timelines.activeScheduledSession(runId, branch.id)?.id ?? null) : null;
    const run = app.store.getRun(runId);
    const stepId = `${runId}_step_${String((run?.stepSeq ?? 0) + 1).padStart(6, '0')}`;
    app.rollCall.close(runId, instanceId, stepId);
    // ponytail: closed DB but run still paused at roll_call — wake coordinator so next advance commits roll_call.closed -> gsl
    try { app.applyControl(runId, 'play_next'); } catch {}
    return { ok: true };
  });
}
